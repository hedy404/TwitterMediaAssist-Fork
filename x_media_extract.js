/*
 * Media extraction for X / Twitter GraphQL payloads.
 *
 * The legacy web client exposed tweet media as
 *   tweet.legacy.extended_entities.media
 * The new X web app (x-web) moves it to
 *   tweet.media_entities2
 * and moves quoted tweets to
 *   tweet.quoted_tweet_results.result
 * while keeping quoted_status_result for the legacy app.
 *
 * Loaded in the page's MAIN world before inject.js. Kept free of DOM/chrome API
 * dependencies so it can also be unit-tested from Node.
 */
(function (global) {
  'use strict'

  // Fields under which a tweet nests another tweet. Media inside these gets a
  // referencedBy pointing at the enclosing tweet so the download button of the
  // outer post includes media from the quoted/retweeted post.
  const QUOTE_KEYS = new Set([
    'quoted_status_result',
    'quoted_tweet_results',
    'nested_quoted_tweet_results',
    'retweeted_status_result',
    'retweeted_status_results'
  ])

  function getTweetId(tweet) {
    if (!tweet || typeof tweet !== 'object') return null
    return (tweet.legacy && tweet.legacy.id_str) || tweet.rest_id || tweet.id_str || null
  }

  function getMediaArray(tweet) {
    if (!tweet || typeof tweet !== 'object') return null
    const candidates = [
      tweet.media_entities2,
      tweet.legacy && tweet.legacy.extended_entities && tweet.legacy.extended_entities.media,
      tweet.extended_entities && tweet.extended_entities.media,
      tweet.legacy && tweet.legacy.entities && tweet.legacy.entities.media
    ]
    for (const candidate of candidates) {
      if (Array.isArray(candidate) && candidate.some(m => m && (m.media_url_https || m.video_info))) {
        return candidate
      }
    }
    return null
  }

  function getScreenName(tweet) {
    const user = tweet && tweet.core && tweet.core.user_results && tweet.core.user_results.result
    const candidates = [
      user && user.core && user.core.screen_name,
      user && user.legacy && user.legacy.screen_name,
      user && user.tweet && user.tweet.core && user.tweet.core.screen_name,
      user && user.tweet && user.tweet.legacy && user.tweet.legacy.screen_name,
      tweet && tweet.user && tweet.user.screen_name,
      tweet && tweet.user_results && tweet.user_results.result && tweet.user_results.result.core &&
        tweet.user_results.result.core.screen_name,
      tweet && tweet.user_results && tweet.user_results.result && tweet.user_results.result.legacy &&
        tweet.user_results.result.legacy.screen_name
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate) return candidate
    }
    return 'unknown'
  }

  function refineImageSource(src) {
    try {
      const url = new URL(src, 'https://x.com/')
      url.searchParams.set('name', 'orig')
      return url.toString()
    } catch (e) {
      return src
    }
  }

  function bestMp4Url(variants) {
    if (!Array.isArray(variants)) return ''
    const usable = variants.filter(v => v && typeof v.url === 'string' && v.url)
    const mp4s = usable.filter(v => v.content_type === 'video/mp4' || /\.mp4(?:$|[?#])/i.test(v.url))
    const pool = mp4s.length ? mp4s : usable
    pool.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))
    return pool.length ? pool[0].url : ''
  }

  function mediaEntry(tweet, media, index, count, referencedBy) {
    const id = getTweetId(tweet)
    if (!id || !media || typeof media !== 'object') return null

    const type = media.type
    let resultType = null
    let url = ''

    if (type === 'photo') {
      if (!media.media_url_https) return null
      resultType = 'image'
      url = refineImageSource(media.media_url_https)
    } else if (type === 'video' || type === 'animated_gif') {
      url = bestMp4Url(media.video_info && media.video_info.variants)
      if (!url) return null
      resultType = type === 'animated_gif' ? 'gif' : 'video'
    } else {
      return null
    }

    const author = getScreenName(tweet)
    const thumbnail = media.media_url_https ? refineImageSource(media.media_url_https) : ''
    const mediaId = media.id_str || (media.id !== undefined && media.id !== null ? String(media.id) : '')
    const entry = {
      type: resultType,
      url,
      readableFilename: `${author}-${id}${count > 1 ? '-' + (index + 1) : ''}`,
      tweetId: id
    }
    if (thumbnail) entry.thumbnail = thumbnail
    if (mediaId) entry.mediaId = mediaId
    if (referencedBy) {
      entry.referencedBy = referencedBy
      entry.referencedByList = [referencedBy]
    }
    return entry
  }

  /**
   * Walk an arbitrary GraphQL payload and return every downloadable media item
   * it contains. Handles both the legacy (`legacy.extended_entities`) and the
   * new x-web (`media_entities2`, `quoted_tweet_results`) schema.
   *
   * @param {unknown} root parsed JSON payload
   * @returns {Array<{type: 'image'|'video'|'gif', url: string, readableFilename: string, tweetId: string, thumbnail?: string, mediaId?: string, referencedBy?: string, referencedByList?: string[]}>}
   */
  function extractMediasFromJson(root) {
    const items = []
    const seenMedia = new Map() // dedupe key -> entry
    // GraphQL payloads are trees, but the same tweet object reference can be
    // reachable both on its own and through a quote. Visit an object again when
    // its context changes (in particular when a referencedBy is discovered).
    const visited = new WeakMap()

    function addTweetMedia(tweet, referencedBy) {
      const media = getMediaArray(tweet)
      if (!media) return
      const usable = media.filter(m => m && m.type && (m.media_url_https || m.video_info))
      usable.forEach((mediaItem, index) => {
        const entry = mediaEntry(tweet, mediaItem, index, usable.length, referencedBy)
        if (!entry) return
        const key = entry.type + '|' + entry.url
        const existing = seenMedia.get(key)
        if (existing) {
          // The same media can be reached both on its own and through a quote.
          // Keep every outer tweet reference; a single media can be quoted by
          // more than one post on the same page.
          if (entry.referencedBy) {
            if (!existing.referencedBy) existing.referencedBy = entry.referencedBy
            if (!Array.isArray(existing.referencedByList)) existing.referencedByList = []
            if (!existing.referencedByList.includes(entry.referencedBy)) {
              existing.referencedByList.push(entry.referencedBy)
            }
          }
          if (entry.thumbnail && !existing.thumbnail) existing.thumbnail = entry.thumbnail
          if (entry.mediaId && !existing.mediaId) existing.mediaId = entry.mediaId
          return
        }
        seenMedia.set(key, entry)
        items.push(entry)
      })
    }

    function visit(node, referencedBy, enclosingTweetId, depth) {
      if (!node || typeof node !== 'object' || depth > 80) return
      const visitKey = (referencedBy || '') + '|' + (enclosingTweetId || '')
      let contexts = visited.get(node)
      if (!contexts) {
        contexts = new Set()
        visited.set(node, contexts)
      }
      if (contexts.has(visitKey)) return
      contexts.add(visitKey)

      if (Array.isArray(node)) {
        for (const item of node) visit(item, referencedBy, enclosingTweetId, depth + 1)
        return
      }

      const ownId = getTweetId(node)
      const media = getMediaArray(node)
      if (ownId && media) addTweetMedia(node, referencedBy)

      const contextId = ownId || enclosingTweetId

      for (const key of Object.keys(node)) {
        const value = node[key]
        if (!value || typeof value !== 'object') continue
        let nextRef = referencedBy
        if (QUOTE_KEYS.has(key)) {
          // Keep the outermost click target as the reference so nested quotes
          // are still downloaded from the outer post's button.
          nextRef = referencedBy || contextId || undefined
        }
        visit(value, nextRef, contextId, depth + 1)
      }
    }

    visit(root, undefined, undefined, 0)
    return items
  }

  global.TMAExtract = {
    extractMediasFromJson,
    // exported for tests / diagnostics
    getTweetId,
    getMediaArray,
    getScreenName,
    refineImageSource,
    bestMp4Url
  }
})(typeof globalThis !== 'undefined' ? globalThis : self)
