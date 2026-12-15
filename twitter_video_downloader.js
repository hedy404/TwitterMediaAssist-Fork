/*
 * Download helpers shared by the service worker (which performs downloads) and
 * the isolated-world content script (which only uses a few URL helpers).
 *
 * No browser-polyfill is required: Chrome 116+ returns promises from the APIs
 * used here.
 */

function sortByBitrate(a, b) {
  return (Number(b && b.bitrate) || 0) - (Number(a && a.bitrate) || 0)
}

/**
 * Pick the highest-bitrate MP4 variant from a media object's video_info.variants.
 * Previously every variant was sorted and the first one returned; with the new
 * x-web schema the first variant is often an HLS .m3u8 playlist, which cannot
 * be saved as an MP4. Prefer MP4 variants explicitly.
 */
function getMaximumBitrate(variants) {
  if (!Array.isArray(variants)) return ''
  const usable = variants.filter(v => v && typeof v.url === 'string' && v.url)
  const mp4s = usable.filter(v => v.content_type === 'video/mp4' || /\.mp4(?:$|[?#])/i.test(v.url))
  const pool = mp4s.length ? mp4s : usable
  pool.sort(sortByBitrate)
  return pool.length ? pool[0].url : ''
}

function refineImageSourceParams(src) {
  try {
    const url = new URL(src, 'https://x.com/')
    url.searchParams.set('name', 'orig')
    return url.toString()
  } catch (e) {
    return src
  }
}

function fileExtension(url) {
  try {
    const path = new URL(url).pathname
    const match = /\.([A-Za-z0-9]{2,5})$/.exec(path)
    return match ? match[1].toLowerCase() : ''
  } catch (e) {
    return ''
  }
}

function getImageFileInfo(url) {
  try {
    const parsed = new URL(url)
    const segment = parsed.pathname.split('/').filter(Boolean).pop() || 'image'
    const queryFormat = parsed.searchParams.get('format')
    const pathFormat = /\.([A-Za-z0-9]{2,5})$/.exec(segment)
    const format = String(queryFormat || (pathFormat && pathFormat[1]) || 'jpg')
      .toLowerCase()
      .replace(/^jpeg$/, 'jpg')
    const base = segment.replace(/\.[^.]+$/, '') || 'image'
    return { base, format }
  } catch (e) {
    return { base: 'image', format: 'jpg' }
  }
}

function downloadMp4Video({ url, readableFilename } = {}) {
  if (!url) return Promise.resolve()
  return chrome.storage.sync.get({
    spcificPathName: false,
    readableName: false
  }).then((items) => {
    const options = {
      url,
      saveAs: items.spcificPathName
    }
    if (items.readableName && readableFilename) {
      options.filename = `${readableFilename}.${fileExtension(url) || 'mp4'}`
      // Other extensions that listen to downloads.onDeterminingFilename make
      // Chrome ignore the filename option above. Queue the name so the service
      // worker's temporary filename listener can still apply it.
      if (typeof queueDownloadFilename === 'function') {
        queueDownloadFilename(url, options.filename)
      }
    }
    return chrome.downloads.download(options)
  }).catch((error) => {
    console.warn('[Twitter Media Assist] MP4 download failed', error)
  })
}

function downloadImage({ url, readableFilename } = {}) {
  if (!url) return Promise.resolve()
  return chrome.storage.sync.get({
    spcificPathName: false,
    readableName: false
  }).then((items) => {
    const { base, format } = getImageFileInfo(url)
    const filename = items.readableName && readableFilename ? readableFilename : base
    const options = {
      url,
      filename: `${filename}.${format}`,
      saveAs: items.spcificPathName
    }
    if (items.readableName && readableFilename && typeof queueDownloadFilename === 'function') {
      queueDownloadFilename(url, options.filename)
    }
    return chrome.downloads.download(options)
  }).catch((error) => {
    console.warn('[Twitter Media Assist] image download failed', error)
  })
}

function processGifVideo({ url, readableFilename } = {}) {
  if (!url) return Promise.resolve()
  return chrome.storage.sync.get({
    isConvertGIF: true,
    isSaveMP4: true
  }).then((items) => {
    if (items.isConvertGIF && typeof convertGif === 'function') {
      convertGif(url, readableFilename)
    }
    if (items.isSaveMP4) {
      downloadMp4Video({ url, readableFilename })
    }
  }).catch((error) => {
    console.warn('[Twitter Media Assist] GIF download failed', error)
  })
}
