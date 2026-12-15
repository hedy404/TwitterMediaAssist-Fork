/*
 * MV3 service worker.
 *
 * Handles download requests from the content script. Media URLs normally come
 * from GraphQL responses captured by inject.js. For tweets loaded before that
 * interception (and for the initial server-rendered page in X's new web app),
 * public tweets fall back to X's own syndication endpoint.
 */
importScripts('twitter_video_downloader.js')

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html'
let creatingOffscreenDocument = null
let gifWorkersPending = 0
const gifActiveDownloads = new Set()
const gifPendingAnchors = new Set()

chrome.runtime.onMessage.addListener(processRequest)
chrome.downloads.onChanged.addListener(onDownloadChanged)

// ------------------------------------------------- readable download names ----
// If ANY extension registers a downloads.onDeterminingFilename listener, Chrome
// ignores the filename option of chrome.downloads.download(). Download-manager
// extensions commonly register one. The old extension handled this by
// temporarily listening and calling suggest() with the readable name. We keep
// that behaviour, registering only while we have a name pending so other
// extensions' downloads are left alone as much as possible.
const pendingDownloadNames = new Map() // url -> queue of suggested filenames
let downloadNameListener = null
let keepDownloadNameListener = false

function ensureDownloadNameListener() {
  if (downloadNameListener) return
  downloadNameListener = (item, suggest) => {
    const queue = pendingDownloadNames.get(item.url)
    if (queue && queue.length) {
      const filename = queue.shift()
      if (!queue.length) pendingDownloadNames.delete(item.url)
      suggest({ filename, conflictAction: 'uniquify' })
    } else {
      // Use the download's normal name for downloads started by other contexts.
      suggest()
    }
    cleanupDownloadNameListenerIfIdle()
  }
  chrome.downloads.onDeterminingFilename.addListener(downloadNameListener)
}

function cleanupDownloadNameListenerIfIdle() {
  if (pendingDownloadNames.size > 0 || keepDownloadNameListener || !downloadNameListener) return
  chrome.downloads.onDeterminingFilename.removeListener(downloadNameListener)
  downloadNameListener = null
}

function queueDownloadFilename(url, filename) {
  if (!url || !filename) return
  const queue = pendingDownloadNames.get(url) || []
  queue.push(filename)
  pendingDownloadNames.set(url, queue)
  ensureDownloadNameListener()

  // If the event never arrives (for example Chrome already determined the
  // name), make sure the temporary listener does not stay registered forever.
  setTimeout(() => {
    const current = pendingDownloadNames.get(url)
    if (!current) return
    const index = current.indexOf(filename)
    if (index >= 0) current.splice(index, 1)
    if (!current.length) pendingDownloadNames.delete(url)
    cleanupDownloadNameListenerIfIdle()
  }, 30000)
}

// When the readable-filename option is on, keep the listener registered as
// soon as the service worker starts. Registering it only in the same task as
// chrome.downloads.download() can occasionally be too late and Chrome then
// falls back to the URL filename. Users who leave the option off never register
// this listener, so other extensions' downloads are not affected.
chrome.storage.sync.get({ readableName: false }).then((items) => {
  keepDownloadNameListener = !!items.readableName
  if (keepDownloadNameListener) ensureDownloadNameListener()
}).catch(() => {})

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'sync' || !changes.readableName) return
  keepDownloadNameListener = !!changes.readableName.newValue
  if (keepDownloadNameListener) {
    ensureDownloadNameListener()
  } else {
    cleanupDownloadNameListenerIfIdle()
  }
})

function onDownloadChanged(delta) {
  if (!delta || typeof delta.id !== 'number') return
  const state = delta.state && delta.state.current
  if (state === 'complete' || state === 'interrupted') {
    if (gifActiveDownloads.delete(delta.id)) maybeFinishGifConversion()
  }
}

function processRequest(request) {
  if (!request || typeof request !== 'object') return
  // Messages addressed to the offscreen document also pass through every
  // extension context; the worker is not their recipient.
  if (request.target === 'offscreen') return

  switch (request.type) {
    case 'video':
      downloadMp4Video(request)
      break

    case 'image':
      downloadImage(request)
      break

    case 'gif':
      processGifVideo(request)
      break

    case 'downloadPost':
      downloadPost(request)
      break

    // results coming back from the offscreen document
    case 'gif-worker-started':
      updateGifWorkers(request.pending)
      break

    case 'gif-converted':
      downloadConvertedGif(request)
      break

    case 'gif-anchored':
      trackAnchoredGifDownload(request)
      break

    case 'gif-failed':
      console.warn('[Twitter Media Assist] GIF conversion failed', request.message)
      updateGifWorkers(request.pending)
      break
  }
}

// --------------------------------------------------------- public fallback ----

function syndicationToken(tweetId) {
  return ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '')
}

/**
 * Fetch a public tweet's media from X's embed/syndication endpoint. This needs
 * no cookies or X-Client-Transaction-Id and therefore survives the frequent
 * GraphQL query-id rotations. Protected or age-restricted tweets may not be
 * returned here; for those the GraphQL payload captured while the user is
 * viewing the post is used instead.
 */
async function fetchSyndicationTweet(tweetId) {
  if (!/^\d+$/.test(String(tweetId))) return null
  const url = 'https://cdn.syndication.twimg.com/tweet-result?id=' + encodeURIComponent(tweetId) +
    '&lang=en&token=' + syndicationToken(tweetId)
  try {
    const response = await fetch(url, {
      credentials: 'omit',
      cache: 'no-store',
      headers: { accept: 'application/json' }
    })
    if (!response.ok) return null
    return await response.json()
  } catch (error) {
    console.warn('[Twitter Media Assist] syndication request failed', tweetId, error)
    return null
  }
}

function bestVariantUrl(media) {
  const variants = media && media.video_info && media.video_info.variants
  if (!Array.isArray(variants)) return ''
  const usable = variants.filter(v => v && typeof v.url === 'string' && v.url)
  const mp4s = usable.filter(v => v.content_type === 'video/mp4' || /\.mp4(?:$|[?#])/i.test(v.url))
  const pool = mp4s.length ? mp4s : usable
  pool.sort(sortByBitrate)
  return pool.length ? pool[0].url : ''
}

function syndicationMediaToItems(json, fallbackScreenName) {
  if (!json || typeof json !== 'object') return []
  const id = String(json.id_str || '')
  if (!id) return []
  const author = (json.user && json.user.screen_name) || fallbackScreenName || 'unknown'

  let mediaList = Array.isArray(json.mediaDetails) ? json.mediaDetails.filter(Boolean) : []

  // A few older responses only include the extracted `photos` / `video` fields.
  if (!mediaList.length) {
    if (Array.isArray(json.photos)) {
      mediaList = mediaList.concat(json.photos.map(p => ({
        type: 'photo',
        media_url_https: typeof p === 'string' ? p : p && p.url
      })))
    }
    if (json.video && typeof json.video === 'object') {
      mediaList = mediaList.concat([{ ...json.video, type: json.video.type || 'video' }])
    }
  }

  const usable = mediaList.filter(m => m && (m.media_url_https || m.video_info))
  const items = []
  usable.forEach((media, index) => {
    const suffix = usable.length > 1 ? '-' + (index + 1) : ''
    const readableFilename = `${author}-${id}${suffix}`
    if (media.type === 'photo') {
      if (!media.media_url_https) return
      items.push({
        type: 'image',
        url: refineImageSourceParams(media.media_url_https),
        readableFilename
      })
    } else if (media.type === 'video' || media.type === 'animated_gif') {
      const url = bestVariantUrl(media)
      if (!url) return
      items.push({
        type: media.type === 'animated_gif' ? 'gif' : 'video',
        url,
        readableFilename
      })
    }
  })
  return items
}

async function downloadPost(request) {
  const domImages = Array.isArray(request.imageUrls)
    ? request.imageUrls.filter(url => typeof url === 'string' && url)
    : []
  const tweetIds = Array.isArray(request.tweetIds) ? request.tweetIds : []
  const shouldTrySyndication = !!request.preferSyndication || (!domImages.length && tweetIds.length > 0)

  let downloaded = 0
  if (shouldTrySyndication) {
    for (const tweet of tweetIds) {
      const id = typeof tweet === 'string' ? tweet : tweet && tweet.id
      const screenName = typeof tweet === 'object' && tweet ? tweet.screenName : ''
      if (!id) continue
      const json = await fetchSyndicationTweet(id)
      if (!json) continue
      const items = syndicationMediaToItems(json, screenName)
      for (const item of items) {
        dispatchMediaItem(item)
        downloaded++
      }
    }
  }

  if (!downloaded && domImages.length) {
    const base = request.fallbackBase || 'twitter-media'
    domImages.forEach((url, index) => {
      downloadImage({
        url,
        readableFilename: base + (domImages.length > 1 ? '-' + (index + 1) : '')
      })
    })
  }
}

function dispatchMediaItem(item) {
  if (!item || !item.url) return
  if (item.type === 'image') {
    downloadImage(item)
  } else if (item.type === 'video') {
    downloadMp4Video(item)
  } else if (item.type === 'gif') {
    processGifVideo(item)
  }
}

// ----------------------------------------------------------- GIF conversion ----

async function convertGif(url, readableFilename) {
  sendSpinnerStateMessage(false)

  try {
    const items = await chrome.storage.sync.get({
      spcificPathName: false,
      readableName: false
    })
    await ensureOffscreenDocument()
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'convert-gif',
      url,
      readableFilename,
      // Default mode uses a Blob URL through <a download> so the filename is
      // kept even when another extension registers onDeterminingFilename.
      // Save As mode uses downloads.download() (data URL) for the file chooser;
      // its filename is also queued for the onDeterminingFilename handler.
      downloadMode: items.spcificPathName ? 'dataUrl' : 'anchor',
      useReadableName: !!items.readableName
    })
  } catch (error) {
    console.warn('[Twitter Media Assist] could not start GIF conversion', error)
    sendSpinnerStateMessage(true)
  }
}

function downloadConvertedGif({ base64, filename, readableFilename, pending }) {
  chrome.storage.sync.get({
    spcificPathName: false,
    readableName: false
  }).then((items) => {
    let downloadFilename = filename
    if (items.readableName && readableFilename) {
      downloadFilename = readableFilename
    }

    // A service worker cannot create object URLs, so hand over the encoded GIF
    // as a data URL. Chrome honours the filename for this download in real
    // desktop Chrome, but another extension's onDeterminingFilename listener can
    // make Chrome ignore it. Queue the name so our own listener (installed for
    // the duration of the download) keeps the old naming rule as well.
    const gifUrl = 'data:image/gif;base64,' + base64
    const gifFilename = downloadFilename + '.gif'
    queueDownloadFilename(gifUrl, gifFilename)
    return chrome.downloads.download({
      url: gifUrl,
      saveAs: items.spcificPathName,
      filename: gifFilename
    })
  }).then((downloadId) => {
    if (typeof downloadId === 'number') {
      gifActiveDownloads.add(downloadId)
      // The download may have completed before we started tracking it.
      chrome.downloads.search({ id: downloadId }).then((items) => {
        const item = items && items[0]
        if (!item || item.state === 'complete' || item.state === 'interrupted') {
          if (gifActiveDownloads.delete(downloadId)) maybeFinishGifConversion()
        }
      }).catch(() => {})
    }
  }).catch((error) => {
    console.warn('[Twitter Media Assist] GIF download failed', error)
  }).finally(() => {
    updateGifWorkers(pending)
  })
}

function updateGifWorkers(pending) {
  gifWorkersPending = Math.max(0, Number(pending) || 0)
  maybeFinishGifConversion()
}

function maybeFinishGifConversion() {
  if (gifWorkersPending > 0) return
  if (gifActiveDownloads.size > 0 || gifPendingAnchors.size > 0) return
  sendSpinnerStateMessage(true)
  closeOffscreenDocument()
}

function trackAnchoredGifDownload({ blobUrl, pending } = {}) {
  if (blobUrl) {
    gifPendingAnchors.add(blobUrl)
    locateAnchoredGifDownload(blobUrl, 0)
  }
  updateGifWorkers(pending)
}

function locateAnchoredGifDownload(blobUrl, attempt) {
  chrome.downloads.search({ url: blobUrl }).then((items) => {
    if (!gifPendingAnchors.has(blobUrl)) return
    const item = items && items[0]

    if (item) {
      gifPendingAnchors.delete(blobUrl)
      if (item.state === 'in_progress') {
        gifActiveDownloads.add(item.id)
        // Close race between the initial state check and completion.
        chrome.downloads.search({ id: item.id }).then((latest) => {
          const current = latest && latest[0]
          if (!current || current.state !== 'in_progress') {
            if (gifActiveDownloads.delete(item.id)) maybeFinishGifConversion()
          }
        }).catch(() => {})
      }
      maybeFinishGifConversion()
      return
    }

    if (attempt < 20) {
      setTimeout(() => locateAnchoredGifDownload(blobUrl, attempt + 1), 250)
      return
    }

    // The anchor download could not be found; do not keep the offscreen
    // document alive forever.
    gifPendingAnchors.delete(blobUrl)
    maybeFinishGifConversion()
  }).catch(() => {
    gifPendingAnchors.delete(blobUrl)
    maybeFinishGifConversion()
  })
}

function ensureOffscreenDocument() {
  if (creatingOffscreenDocument) return creatingOffscreenDocument

  creatingOffscreenDocument = (async () => {
    if (await hasOffscreenDocument()) return
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ['WORKERS', 'BLOBS'],
      justification: 'Decode a video on a canvas and encode it as a GIF in a web worker.'
    })
  })().finally(() => {
    creatingOffscreenDocument = null
  })

  return creatingOffscreenDocument
}

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)]
  })
  return contexts.length > 0
}

async function closeOffscreenDocument() {
  try {
    if (!await hasOffscreenDocument()) return
    await chrome.offscreen.closeDocument()
  } catch (error) {
    console.warn('[Twitter Media Assist] could not close offscreen document', error)
  }
}

function sendSpinnerStateMessage(hide) {
  chrome.tabs.query({
    currentWindow: true,
    url: [
      '*://*.twitter.com/*',
      '*://twitter.com/*',
      '*://*.x.com/*',
      '*://x.com/*'
    ]
  }).then((tabs) => {
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { hideSpinner: hide }).catch(() => {
        // tab has no content script listening
      })
    }
  }).catch(() => {})
}
