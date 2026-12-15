/*
 * Isolated-world content script: adds download buttons and asks the service
 * worker to download media.
 *
 * Supports both site versions:
 *  - rweb (legacy X): <article> with div[role="group"] icon rows
 *  - x-web (new X, rolled out from Nov 2026): action bars with direct
 *    [data-engagement-action] children, and no data-testid attributes.
 */

const downloadButton = '<div class="ProfileTweet-action tva_download_action"><button class="ProfileTweet-actionButton u-textUserColorHover js-actionButton tva_js_download" type="button"><div class="IconContainer js-tooltip" data-original-title="Video Download"><span class="Icon Icon--medium tva_download_icon"></span><span class="u-hiddenVisually"></span></div></button></div>'
const progressPopup = '<div class="stream-item tva_ext_container tva_hide" aria-live="polite"><div class="tva_ext_spinner"><div class="tva_spinner"></div></div><div class="tva_ext_text_box"><p class="tva_ext_text">GIF Converting...</p></div></div>'
const downloadIcon = '<g xmlns="http://www.w3.org/2000/svg"><path d="M 21 15 L 20.98 18.51 C 20.98 19.89 19.86 21 18.48 21 L 5.5 21 C 4.11 21 3 19.88 3 18.5 L 3 15 L 5 15 L 5 18.5 C 5 18.78 5.22 19 5.5 19 L 18.48 19 C 18.76 19 18.98 18.78 18.98 18.5 L 19 15 L 21 15 Z M 12 16 L 17.7 10.3 L 16.29 8.88 L 13 12.18 L 13 2.59 L 11 2.59 L 11 12.18 L 7.7 8.88 L 6.29 10.3 L 12 16 Z" style=""/></g>'
const reactProgressPopup = '<div class="tva-react-spinner-wrapper"><div class="tva_spinner tva_spinner_old"></div><span class="css-901oao css-16my406 r-1qd0xha r-ad9z0x r-bcqeeo r-qvutc0">GIFing...</span></div>'

const modalCalss = 'div[aria-modal="true"]'
const SESSION_KEY = 'rectifying@gmail.com'
const XWEB_BUTTON_ATTR = 'data-twa-xweb-download'
const XWEB_BUTTON_SELECTOR = '[' + XWEB_BUTTON_ATTR + ']'
const XWEB_DOWNLOAD_PATH = 'M 21 15 L 20.98 18.51 C 20.98 19.89 19.86 21 18.48 21 L 5.5 21 C 4.11 21 3 19.88 3 18.5 L 3 15 L 5 15 L 5 18.5 C 5 18.78 5.22 19 5.5 19 L 18.48 19 C 18.76 19 18.98 18.78 18.98 18.5 L 19 15 L 21 15 Z M 12 16 L 17.7 10.3 L 16.29 8.88 L 13 12.18 L 13 2.59 L 11 2.59 L 11 12.18 L 7.7 8.88 L 6.29 10.3 L 12 16 Z'

let hideViewCount = false

// ----------------------------------------------------------- shared helpers ----

function getElement(scope) {
    if (!scope) return null
    if (scope.jquery) scope = scope[0]
    return scope && scope.nodeType === 1 ? scope : null
}

function readSessionData() {
    try {
        const data = JSON.parse(sessionStorage.getItem(SESSION_KEY) || '[]')
        return Array.isArray(data) ? data : []
    } catch (e) {
        return []
    }
}

function sendRuntimeMessage(message) {
    try {
        const result = chrome.runtime.sendMessage(message)
        if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch (e) {
        // extension context invalidated (e.g. extension reloaded); ignore
    }
}

function looksLikeTweetTimestamp(text) {
    if (!text) return false
    return /\d{1,2}:\d{2}/.test(text) ||
        /(?:^|\D)(?:19|20)\d{2}(?:\D|$)/.test(text) ||
        /\d{1,2}\s*(?:年|月|日)/.test(text) ||
        /\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/.test(text)
}

function getPostIdentity(scope) {
    const element = getElement(scope)
    if (!element) return { tweetId: null, screenName: null }

    let href = ''
    const holder = element.closest('[data-href]')
    if (holder) href = holder.getAttribute('data-href') || ''

    if (!href && element.querySelectorAll) {
        const links = Array.from(element.querySelectorAll('a[href*="/status/"]'))
            .filter(link => /\/status\/\d+/.test(link.getAttribute('href') || ''))

        const linkText = link => (link.innerText || link.textContent || '').trim()
        const pageMatch = /^\/(?:i\/web\/)?(?:[^/]+\/)?status\/(\d+)(?:\/|$)/.exec(location.pathname)
        const pageTweetId = pageMatch ? pageMatch[1] : null
        const timestampLinks = links.filter(link => looksLikeTweetTimestamp(linkText(link)))

        // Focused tweets (the main post of a status page) have no [data-href]
        // wrapper. Their first status link can belong to a quoted tweet, so do
        // not blindly pick the first status link: prefer the post's own
        // timestamp link (which carries the date/time text).
        const preferred =
            links.find(link => link.querySelector('time')) ||
            links.find(link => /-time$/.test(link.id || '')) ||
            (pageTweetId && timestampLinks.find(link =>
                (link.getAttribute('href') || '').includes('/status/' + pageTweetId))) ||
            (pageTweetId && !element.closest('[role="article"]') &&
                links.find(link => (link.getAttribute('href') || '').includes('/status/' + pageTweetId))) ||
            timestampLinks[0] ||
            links.find(link => linkText(link)) ||
            links[0]

        if (preferred) href = preferred.getAttribute('href') || ''
    }

    if (!href) href = location.pathname

    let pathname = location.pathname
    try {
        pathname = new URL(href, location.href).pathname
    } catch (e) {
        // keep current path
    }

    let match = /^\/(?:i\/web\/)?(?:([A-Za-z0-9_]+)\/)?status\/(\d+)/.exec(pathname)
    if (!match) match = /\/status\/(\d+)/.exec(pathname)
    if (!match) return { tweetId: null, screenName: null }

    if (match.length >= 3 && match[2] !== undefined && /^\d+$/.test(match[2])) {
        return { tweetId: match[2], screenName: match[1] || null }
    }
    return { tweetId: match[1] || null, screenName: null }
}

function refineImageUrl(src) {
    try {
        const url = new URL(src, location.href)
        url.searchParams.set('name', 'orig')
        return url.toString()
    } catch (e) {
        return src
    }
}

function collectDomImageUrls(scope) {
    const urls = []
    const seen = new Set()
    if (!scope || !scope.querySelectorAll) return urls
    for (const img of scope.querySelectorAll('img')) {
        const src = img.currentSrc || img.getAttribute('src') || ''
        if (!/^https?:\/\/pbs\.twimg\.com\/media\//i.test(src)) continue
        const refined = refineImageUrl(src)
        const key = refined.split('?')[0]
        if (seen.has(key)) continue
        seen.add(key)
        urls.push(refined)
    }
    return urls
}

function collectLinkedMediaTweetIds(scope, mainTweetId) {
    const ids = new Set()
    if (!scope || !scope.querySelectorAll) return []
    for (const link of scope.querySelectorAll('a[href*="/status/"]')) {
        const href = link.getAttribute('href') || ''
        const match = /\/status\/(\d+)\/(?:photo|video)(?:\/|$)/.exec(href)
        if (match && match[1] !== mainTweetId) ids.add(match[1])
    }
    return Array.from(ids)
}

function mediaMatchesTweet(media, tweetId) {
    if (!media || !tweetId) return false
    if (media.tweetId === tweetId) return true
    if (media.referencedBy === tweetId) return true
    return Array.isArray(media.referencedByList) && media.referencedByList.includes(tweetId)
}

function pbsMediaKey(url) {
    try {
        const parsed = new URL(url, location.href)
        if (!/(^|\.)pbs\.twimg\.com$/i.test(parsed.hostname)) return ''
        return parsed.hostname.toLowerCase() + parsed.pathname.replace(/\.[a-z0-9]{2,5}$/i, '')
    } catch (e) {
        return ''
    }
}

/**
 * When a quote/retweet was loaded separately, its media can be in
 * sessionStorage without a referencedBy relation to the clicked post. Match
 * the already-rendered media (video poster / image) against the thumbnail or
 * media id captured for each entry, so the outer post's button still finds it.
 */
function collectDomMediaMatches(scope, sessionData) {
    if (!scope || !scope.querySelectorAll) return []
    const keys = new Set()
    const videoIds = new Set()
    const add = (url) => {
        if (!url) return
        const key = pbsMediaKey(url)
        if (key) keys.add(key)
        const match = /(?:amplify_video_thumb|ext_tw_video_thumb)\/(\d+)/.exec(url)
        if (match) videoIds.add(match[1])
    }
    for (const node of scope.querySelectorAll('video, img')) {
        if (node.tagName === 'VIDEO') {
            add(node.getAttribute('poster') || '')
            add(node.getAttribute('src') || '')
        } else {
            add(node.currentSrc || node.getAttribute('src') || '')
        }
    }
    if (!keys.size && !videoIds.size) return []
    return sessionData.filter(media => {
        if (!media || !media.url) return false
        if (media.thumbnail && keys.has(pbsMediaKey(media.thumbnail))) return true
        if (media.url && keys.has(pbsMediaKey(media.url))) return true
        if (media.mediaId && videoIds.has(String(media.mediaId))) return true
        return false
    })
}

/**
 * Download everything belonging to one post (or one media-viewer dialog).
 * Session data captured from GraphQL is authoritative (works for protected
 * tweets and quotes); otherwise we use media already in the DOM (photos) or X's
 * public syndication endpoint (videos / GIFs, or all media on mixed posts).
 */
function requestDownloadForScope(scope) {
    const element = getElement(scope)
    if (!element) return

    const identity = getPostIdentity(element)
    const sessionData = readSessionData()

    if (identity.tweetId) {
        const related = sessionData.filter(media =>
            media && media.url && mediaMatchesTweet(media, identity.tweetId)
        )
        if (related.length) {
            related.forEach(sendRuntimeMessage)
            return
        }
    }

    // Fall back to media actually rendered in this post. The quote/retweet
    // relation can be missing (loaded in a separate response, or the same
    // media quoted by several posts and only one relation kept); the video
    // poster / image still identifies the captured media entry.
    const linkedIds = collectLinkedMediaTweetIds(element, identity.tweetId)
    const domMatches = collectDomMediaMatches(element, sessionData)
    const matchedByDom = new Set(domMatches)
    const candidateTweetIds = new Set(linkedIds)
    for (const media of domMatches) {
        if (media && media.tweetId) candidateTweetIds.add(media.tweetId)
    }
    const altByUrl = new Map()
    for (const media of sessionData) {
        if (!media || !media.url) continue
        const mediaRefs = [media.referencedBy]
        if (Array.isArray(media.referencedByList)) mediaRefs.push(...media.referencedByList)
        const altMatch =
            matchedByDom.has(media) ||
            (media.tweetId && candidateTweetIds.has(media.tweetId)) ||
            mediaRefs.some(ref => ref && candidateTweetIds.has(ref))
        if (!altMatch) continue
        altByUrl.set(media.type + '|' + media.url, media)
    }
    if (altByUrl.size) {
        altByUrl.forEach(sendRuntimeMessage)
        return
    }

    const images = collectDomImageUrls(element)
    const hasVideo = !!element.querySelector('video')

    const tweetIds = []
    if (identity.tweetId) {
        tweetIds.push({ id: identity.tweetId, screenName: identity.screenName })
    }
    for (const id of linkedIds) {
        if (id !== identity.tweetId) tweetIds.push({ id, screenName: null })
    }

    const base = identity.tweetId
        ? `${identity.screenName || 'unknown'}-${identity.tweetId}`
        : 'twitter-media'

    if (hasVideo || (!images.length && tweetIds.length)) {
        sendRuntimeMessage({
            type: 'downloadPost',
            tweetIds,
            imageUrls: images,
            preferSyndication: true,
            fallbackBase: base
        })
    } else if (images.length) {
        images.forEach((url, index) => {
            sendRuntimeMessage({
                type: 'image',
                url,
                readableFilename: base + (images.length > 1 ? '-' + (index + 1) : '')
            })
        })
    }
}

function downloadMediaObject(event) {
    event.stopPropagation()
    event.preventDefault()

    const scope = $(event.currentTarget).closest(event.data)[0]
    if (scope) requestDownloadForScope(scope)
}

// ---------------------------------------------------------------- x-web UI ----

function isXWebElement(el) {
    const element = getElement(el)
    if (!element) return false
    if (element.matches && element.matches('[data-engagement-action]')) return true
    if (element.closest && element.closest('[data-engagement-action]')) return true
    if (element.querySelector && element.querySelector('[data-engagement-action]')) return true
    return false
}

function scopeHasMedia(scope) {
    if (!scope || !scope.querySelector) return false
    if (scope.querySelector(
        'video, img[src*="pbs.twimg.com/media/"], img[src*="pbs.twimg.com/ext_tw_video_thumb/"], ' +
        'img[src*="pbs.twimg.com/amplify_video_thumb/"], div[data-testid="tweetPhoto"], ' +
        '.AdaptiveMedia-video, .AdaptiveMedia-photoContainer'
    )) return true
    return !!scope.querySelector('a[href*="/photo/"], a[href*="/video/"]')
}

function addXWebDownloadButton(share) {
    const button = share.cloneNode(true)
    button.removeAttribute('id')
    button.removeAttribute('aria-haspopup')
    button.removeAttribute('aria-expanded')
    button.removeAttribute('aria-describedby')
    button.removeAttribute('data-slot')
    button.removeAttribute('data-base-ui-tooltip-trigger')
    button.setAttribute('data-engagement-action', 'twa-download')
    button.setAttribute(XWEB_BUTTON_ATTR, '')
    button.setAttribute('aria-label', 'Download media')
    button.setAttribute('title', 'Download media')
    button.setAttribute('type', 'button')

    const svg = button.querySelector('svg')
    if (svg) {
        svg.setAttribute('viewBox', '0 0 24 24')
        svg.setAttribute('fill', 'currentColor')
        svg.innerHTML = '<path d="' + XWEB_DOWNLOAD_PATH + '"></path>'
    }

    share.parentNode.insertBefore(button, share.nextSibling)
    button.addEventListener('click', onXWebDownloadClick, true)
}

function closestPostOrDialog(node) {
    if (!node || !node.closest) return null
    return node.closest('article') ||
        node.closest('[role="article"]') ||
        node.closest('[role="dialog"], [data-slot="xds-modal-surface"], [aria-modal="true"]')
}

function onXWebDownloadClick(event) {
    event.preventDefault()
    event.stopPropagation()

    const button = event.currentTarget
    const article = button.closest('article')
    const scope = article || button.closest('[role="dialog"], [data-slot="xds-modal-surface"], [aria-modal="true"]')
    if (scope) requestDownloadForScope(scope)
}

/**
 * New x-web action bar:
 *   <div role="group" id="...-counts">
 *     <div data-engagement-action="reply">...
 *     <div data-engagement-action="retweet">...
 *     <div data-engagement-action="like">...
 *     <div data-engagement-action="generic">... (views)
 *     <div class="flex shrink-0 items-center">...bookmark... <button data-engagement-action="share">...
 *
 * Visually clone the share button (and its classes) so the added button matches
 * X's own action bar. Only one button is added per action bar.
 */
function injectXWebButtons(root) {
    const element = root && root.jquery ? root[0] : root
    if (!element || (element.nodeType !== Node.ELEMENT_NODE && element.nodeType !== Node.DOCUMENT_NODE && element.nodeType !== Node.DOCUMENT_FRAGMENT_NODE)) return

    const bars = []
    if (element.matches && element.matches('[role="group"]')) bars.push(element)
    if (element.querySelectorAll) {
        for (const bar of element.querySelectorAll('[role="group"]')) bars.push(bar)
    }

    for (const bar of bars) {
        if (!bar.isConnected) continue
        if (!bar.querySelector(':scope > [data-engagement-action="like"]')) continue
        if (bar.querySelector(XWEB_BUTTON_SELECTOR)) continue

        const share = bar.querySelector('[data-engagement-action="share"]')
        if (!share) continue

        const article = share.closest('article')
        const scope = article || share.closest('[role="dialog"], [data-slot="xds-modal-surface"], [aria-modal="true"]')
        if (!scope || !scopeHasMedia(scope)) continue

        addXWebDownloadButton(share)
    }
}

// ------------------------------------------------------------- legacy UI ----

function hasMedia(element) {
    if (!element || typeof element.outerHTML !== 'string') return false
    const isImage = element.outerHTML.includes('pbs.twimg.com/media')
    const isVideo = ($(element).html() || '').includes('video')
    return isImage || isVideo
}

function removeStatIcon(content) {
    const tweet = $(content).closest('article')
    const iconsGroups = tweet.find('div[role="group"]')
    const dateStatLabel = tweet.find('div.css-1dbjc4n.r-1d09ksm.r-1471scf.r-18u37iz.r-1wbh5a2')

    for (const groupElement of iconsGroups) {
        const group = $(groupElement)
        const statIcon = group.find('path[d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z"]')
        statIcon.parents('div.css-1dbjc4n.r-18u37iz.r-1h0z5md').remove()
    }

    if (dateStatLabel.length > 0) {
        dateStatLabel.children('div.r-1q142lx.r-s1qlax').remove()
        dateStatLabel.children('div.r-1nao33i').remove()
    }
}

function injectReactModalDownloadButton(modal) {
    if (!modal || !modal.length) return
    if (isXWebElement(modal)) return
    if (modal.find('div[role="group"] div.tva-modal-download-icon').length) return

    const icon = modal.find('div[role="group"] div:nth-child(4)')
    if (!icon.length) return

    icon.after(icon.clone())
    const download = icon.next()
    download.addClass('tva-modal-download-icon')
    download.children('div:first-child').data('testid', 'download')
    download.children('div:first-child').attr('aria-label', 'Media Download')
    download.find('svg').html(downloadIcon)
    download.click(modalCalss, downloadMediaObject)

    icon.attr('class', icon.prev().attr('class'))
}

function injectReactDownloadButton(target) {
    if (isXWebElement(target)) return

    const tweet = $(target).closest('article')

    if (!tweet.length) {
        const modal = $(target).closest(modalCalss)
        if (modal.length) injectReactModalDownloadButton(modal)
        return
    }

    if (isXWebElement(tweet)) return
    if (tweet.find('div[role="group"] div.tva-download-icon').length) return

    const iconsGroups = tweet.find('div[role="group"]')
    if (!iconsGroups.length) return
    const lastIcon = $(iconsGroups[iconsGroups.length - 1]).children('div:last-child')
    if (!lastIcon.length) return

    const download = lastIcon.clone()
    lastIcon.addClass('r-13awgt0 r-18u37iz r-1h0z5md')
    download.addClass('tva-download-icon')
    download.children('div:first-child').data('testid', 'download')
    download.children('div:first-child').attr('aria-label', 'Media Download')
    download.find('svg').html(downloadIcon)
    download.click('article', downloadMediaObject)

    const button = download.find('div > button')
    if (button.length) {
        button.removeAttr('aria-disabled')
        button.removeAttr('disabled')
        button.removeClass()
        button.addClass('css-175oi2r r-1777fci r-bt1l66 r-bztko3 r-lrvibr r-1loqt21 r-1ny4l3l')
    }

    lastIcon.after(download)
}

function injectDownloadButton(target) {
    if (isXWebElement(target)) return
    const tweet = $(target).closest('.tweet')
    if (!isVideoExist(tweet)) return
    if (isVideoDownloadButton(tweet)) return

    const favIcon = $(tweet).find('div.ProfileTweet-action--favorite')[0]
    if (!favIcon) return

    $(favIcon).after(downloadButton)
    $(favIcon).siblings('.tva_download_action').find('button.tva_js_download').click('.tweet', downloadMediaObject)
}

function isVideoExist(target) {
    return $(target).find('.AdaptiveMedia-video')[0]
}

function isVideoDownloadButton(target) {
    return $(target).find('button.tva_js_download')[0]
}

function analysisDom(content) {
    if (isXWebElement(content)) return
    if (hideViewCount) removeStatIcon(content)
    if (hasMedia(content)) injectReactDownloadButton(content)
}

function injectAdditionalDownloadButtons(insertedElement) {
    if (!insertedElement || insertedElement.nodeType !== Node.ELEMENT_NODE) return

    // New x-web posts
    injectXWebButtons(insertedElement)
    // The action bar is often rendered before its media. Re-check the whole
    // containing post when anything inside it is added (media, share button,
    // a re-rendered child), otherwise that post keeps a bar without a button.
    const rescanScope = closestPostOrDialog(insertedElement)
    if (rescanScope && rescanScope !== insertedElement) injectXWebButtons(rescanScope)

    // Legacy rweb posts
    const tweets = $(insertedElement).find('article')
    if (tweets.length) {
        tweets.each((index, element) => {
            analysisDom(element)
        })
    } else {
        analysisDom(insertedElement)
    }

    $(insertedElement).find('.AdaptiveMedia-video').each(function () {
        injectDownloadButton(this)
    })
}

// ------------------------------------------------------------- lifecycle ----

const callback = function (mutationsList) {
    for (const mutation of mutationsList) {
        if (mutation.type !== 'childList') continue
        mutation.addedNodes.forEach(node => {
            if (node.nodeType === Node.ELEMENT_NODE) injectAdditionalDownloadButtons(node)
        })
        mutation.removedNodes.forEach(node => {
            if (node.nodeType !== Node.ELEMENT_NODE) return
            const removedOurButton =
                (node.matches && node.matches(XWEB_BUTTON_SELECTOR)) ||
                (node.querySelector && node.querySelector(XWEB_BUTTON_SELECTOR))
            if (!removedOurButton) return
            const scope = closestPostOrDialog(mutation.target)
            if (scope && scope.isConnected) injectXWebButtons(scope)
        })
    }
}

function initialize() {
    injectXWebButtons(document)

    $('.tweet').each(function () {
        injectDownloadButton(this)
    })

    // Pages that were already rendered before this content script ran (the new
    // X app is server-rendered, so its posts do not arrive as mutations).
    for (const article of document.querySelectorAll('article')) {
        analysisDom(article)
    }

    $('body').append(progressPopup)
    $('.tva_ext_container').css('z-index', getMaximumZindex() + 1)
}

function startObserver() {
    if (!document.body) {
        document.addEventListener('DOMContentLoaded', startObserver, { once: true })
        return
    }
    const observer = new MutationObserver(callback)
    observer.observe(document.body, { childList: true, subtree: true })
}

function toggleReactProgressPopup(request) {
    if ($('.tweet').length) {
        if (request.hideSpinner) {
            $('.tva_ext_container').addClass('tva_hide')
        } else {
            $('.tva_ext_container').removeClass('tva_hide')
        }
        return
    }

    let spinner = $('.tva-react-spinner-wrapper')
    if (request.hideSpinner) {
        if (spinner.length) spinner.remove()
        return
    }
    if (spinner.length) return

    if (document.documentElement.hasAttribute('data-app-version') || document.querySelector('[data-engagement-action]')) {
        $('body').append('<div class="tva-react-spinner-wrapper tva_xweb_progress"><div class="tva_xweb_spinner"></div><span class="tva_xweb_progress_text">GIFing...</span></div>')
        return
    }

    const target = $('.css-1dbjc4n.r-16y2uox.r-1wbh5a2.r-1pi2tsx.r-1777fci h2:first-child')
    if (target.length) target.append($(reactProgressPopup))
}

function processRequest(request) {
    if (request && typeof request === 'object' && 'hideSpinner' in request) {
        toggleReactProgressPopup(request)
    }
}

function getMaximumZindex() {
    function intOrNaN(x) {
        return /^\d+$/.test(x) ? +x : NaN
    }

    let maxZ = 0
    $('div').each((element, index) => {
        try {
            var indexCurrent = intOrNaN($(element).css('z-index'))
            if (indexCurrent > maxZ) maxZ = indexCurrent
        } catch (e) {
            // ignore
        }
    })
    return maxZ
}

chrome.runtime.onMessage.addListener(processRequest)

chrome.storage.sync.get({ hideViewCount: false }).then((items) => {
    hideViewCount = !!items.hideViewCount
    document.documentElement.classList.toggle('tma-hide-view-count', hideViewCount)
}).catch(() => {})

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        initialize()
        startObserver()
    }, { once: true })
} else {
    initialize()
    startObserver()
}

window.addEventListener('load', () => {
    // Catch content rendered/hydrated just after DOMContentLoaded.
    injectXWebButtons(document)
})

window.addEventListener('pageshow', function (event) {
    // Clear stale per-tab media cache only when restoring from bfcache. Clearing
    // unconditionally on the initial pageshow would drop media captured while
    // the page was loading.
    if (!event.persisted) return
    try {
        sessionStorage.removeItem(SESSION_KEY)
    } catch (e) {
        // ignore
    }
})
