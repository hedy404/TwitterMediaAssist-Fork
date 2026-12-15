/*
 * The MV3 service worker has no DOM. GIF conversion (video -> canvas frames ->
 * GIF encoder worker) therefore runs in this offscreen document.
 *
 * Two ways of handing the finished GIF to the browser:
 *  - anchor download (default): keeps the requested filename. Chrome's
 *    anchor-clicked Blob URL keeps the requested filename even when another
 *    extension's onDeterminingFilename listener makes Chrome ignore the
 *    downloads.download() filename option.
 *  - data URL (saveAs option): the service worker calls
 *    chrome.downloads.download({..., saveAs: true}) so the user gets a Save As
 *    dialog. The desired filename is passed and is also queued through the
 *    service worker's onDeterminingFilename handler.
 */
let workerSpace = {}

const CAPTURE_INTERVAL = 33
const PLAY_SPEED_RATE = 2.0
// Keep created blob URLs alive for the lifetime of this document. The service
// worker closes the document only after the downloads have completed.
const keptBlobUrls = []

chrome.runtime.onMessage.addListener(processRequest)

function processRequest(request) {
  if (!request || request.target !== 'offscreen') return
  if (request.type === 'convert-gif') {
    convertGif(request.url, request.readableFilename, {
      downloadMode: request.downloadMode === 'dataUrl' ? 'dataUrl' : 'anchor',
      useReadableName: !!request.useReadableName
    })
  }
}

function convertGif(url, readableFilename, options = {}) {
  if (!url) return

  var filename = url.substring(url.lastIndexOf('/') + 1).split('.')[0].split('?')[0]
  var worker = createWorker(filename, readableFilename, options)
  notifyWorkerCount()

  var canvas = document.createElement('canvas')
  var context = canvas.getContext('2d')
  var video = document.createElement('video')

  video.crossOrigin = 'anonymous'
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  video.playbackRate = PLAY_SPEED_RATE
  video.onerror = () => reportFailure(filename, 'could not load ' + url)
  video.oncanplaythrough = processVideo(canvas, context, video, worker)
  video.src = url
}

function notifyWorkerCount() {
  chrome.runtime.sendMessage({
    type: 'gif-worker-started',
    pending: numberOfWorker()
  }).catch(() => {})
}

function createWorker(filename, readableFilename, options) {
  workerSpace[filename] = new Worker('gif_converter.js')
  workerSpace[filename].onmessage = processWorkerData(filename, readableFilename, options)
  workerSpace[filename].onerror = (event) => {
    reportFailure(filename, event && event.message ? event.message : 'GIF encoder worker error')
  }
  return workerSpace[filename]
}

function processWorkerData(filename, readableFilename, options) {
  return (event) => {
    disposeWorker(filename)

    if (options.downloadMode === 'dataUrl') {
      // Let the service worker open the Save As dialog.
      chrome.runtime.sendMessage({
        type: 'gif-converted',
        base64: event.data,
        filename,
        readableFilename,
        pending: numberOfWorker()
      }).catch(() => {})
      return
    }

    try {
      const bytes = base64ToBytes(event.data)
      const blob = new Blob([bytes], { type: 'image/gif' })
      const blobUrl = URL.createObjectURL(blob)
      keptBlobUrls.push(blobUrl)

      const base = options.useReadableName && readableFilename ? readableFilename : filename
      const anchor = document.createElement('a')
      anchor.href = blobUrl
      anchor.download = base + '.gif'
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()

      chrome.runtime.sendMessage({
        type: 'gif-anchored',
        blobUrl,
        pending: numberOfWorker()
      }).catch(() => {})
    } catch (error) {
      reportFailure(filename, String(error && error.message || error))
    }
  }
}

function base64ToBytes(base64) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function reportFailure(filename, message) {
  disposeWorker(filename)
  chrome.runtime.sendMessage({
    type: 'gif-failed',
    message,
    pending: numberOfWorker()
  }).catch(() => {})
}

function disposeWorker(filename) {
  if (!workerSpace[filename]) return
  try {
    workerSpace[filename].terminate()
  } catch (e) {
    // ignore
  }
  delete workerSpace[filename]
}

function processVideo(canvas, context, video, worker) {
  return () => {
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    captureVideo(context, video, worker).catch((error) => {
      reportFailure(currentFilename(worker), String(error && error.message || error))
    })
  }
}

function currentFilename(worker) {
  for (const name of Object.keys(workerSpace)) {
    if (workerSpace[name] === worker) return name
  }
  return 'twitter-gif'
}

async function captureVideo(context, video, worker) {
  worker.postMessage({
    delay: CAPTURE_INTERVAL * PLAY_SPEED_RATE,
    w: video.videoWidth,
    h: video.videoHeight
  })

  await video.play()
  while (!video.ended) {
    draw(context, video, worker)
    await sleep(CAPTURE_INTERVAL)
  }

  worker.postMessage({})
}

function draw(context, video, worker) {
  context.drawImage(video, 0, 0, video.videoWidth, video.videoHeight)
  var imageData = context.getImageData(0, 0, video.videoWidth, video.videoHeight)
  worker.postMessage({ frame: imageData })
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function numberOfWorker() {
  return Object.keys(workerSpace).length
}
