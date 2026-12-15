/*
 * Runs in the page's MAIN world at document_start, before X's own scripts.
 * It wraps fetch/XHR so media URLs from GraphQL responses can be remembered
 * even when the media element itself only exposes a blob: URL.
 *
 * The parsed data is written to sessionStorage. Content scripts (isolated
 * world) share the page's sessionStorage, so the download button can read it.
 */
(function () {
  'use strict'

  const INSTALL_FLAG = '__tma_inject_v350__'
  if (window[INSTALL_FLAG]) return
  window[INSTALL_FLAG] = true

  const SESSION_KEY = 'rectifying@gmail.com'
  const MAX_STORED_MEDIA = 4000
  const extractor = window.TMAExtract

  function getRequestUrl(input) {
    try {
      if (typeof input === 'string') return new URL(input, location.href).href
      if (input instanceof URL) return input.href
      if (input && typeof input === 'object' && typeof input.url === 'string') {
        return new URL(input.url, location.href).href
      }
    } catch (e) {
      // ignore malformed URLs
    }
    return ''
  }

  function shouldIntercept(url) {
    if (!url) return false
    try {
      const path = new URL(url).pathname
      // Legacy: /i/api/graphql/<query>/<operation>
      // New x-web: /graphql/<hash>/<operation> (often prefixed with /i/api)
      return path.includes('/graphql') ||
        path.includes('/TweetDetail') ||
        path.includes('/tweet-result')
    } catch (e) {
      return false
    }
  }

  function readSession() {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(SESSION_KEY) || '[]')
      return Array.isArray(parsed) ? parsed : []
    } catch (e) {
      return []
    }
  }

  function mergeMediaIntoSession(incoming) {
    if (!Array.isArray(incoming) || !incoming.length) return

    const existing = readSession()
    const byUrl = new Map()
    for (const item of existing) {
      if (item && item.url) byUrl.set(item.url, item)
    }

    let changed = false
    for (const item of incoming) {
      if (!item || !item.url || !item.type) continue
      const previous = byUrl.get(item.url)
      if (previous) {
        // Later responses can reveal quote relations (including several
        // different outer posts quoting the same media) or the thumbnail /
        // media id. Merge that information into the existing entry.
        let enriched = false
        if (item.thumbnail && !previous.thumbnail) {
          previous.thumbnail = item.thumbnail
          enriched = true
        }
        if (item.mediaId && !previous.mediaId) {
          previous.mediaId = item.mediaId
          enriched = true
        }
        const refs = new Set()
        if (previous.referencedBy) refs.add(previous.referencedBy)
        if (Array.isArray(previous.referencedByList)) {
          for (const ref of previous.referencedByList) if (ref) refs.add(ref)
        }
        if (item.referencedBy) refs.add(item.referencedBy)
        if (Array.isArray(item.referencedByList)) {
          for (const ref of item.referencedByList) if (ref) refs.add(ref)
        }
        if (refs.size) {
          const merged = Array.from(refs)
          if (!previous.referencedBy) {
            previous.referencedBy = merged[0]
            enriched = true
          }
          if (!Array.isArray(previous.referencedByList) ||
              previous.referencedByList.length !== merged.length ||
              merged.some(ref => !previous.referencedByList.includes(ref))) {
            previous.referencedByList = merged
            enriched = true
          }
        }
        if (enriched) changed = true
        continue
      }
      byUrl.set(item.url, item)
      existing.push(item)
      changed = true
    }

    if (!changed) return

    let trimmed = existing
    if (trimmed.length > MAX_STORED_MEDIA) {
      trimmed = trimmed.slice(trimmed.length - MAX_STORED_MEDIA)
    }

    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(trimmed))
    } catch (e) {
      // Quota exceeded: keep the newest batch rather than failing completely.
      try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(incoming.slice(-MAX_STORED_MEDIA)))
      } catch (ignored) {
        // Give up; the download fallback still works for public posts.
      }
    }
  }

  function processJsonData(json) {
    if (!json || typeof json !== 'object') return
    if (!extractor) return
    try {
      const medias = extractor.extractMediasFromJson(json)
      if (medias && medias.length) mergeMediaIntoSession(medias)
    } catch (e) {
      // JSON shaped unexpectedly (marketing/error payload); ignore.
    }
  }

  function handleJsonText(url, text) {
    if (!text || (text[0] !== '{' && text[0] !== '[')) return
    let json
    try {
      json = JSON.parse(text)
    } catch (e) {
      return
    }
    processJsonData(json)
  }

  // ------------------------------------------- x-web SSR / Relay data ----
  // The new X web app is server-rendered. Its initial tweet payload (including
  // media that is only rendered for logged-in users, e.g. age-restricted
  // posts) never goes through window.fetch. The payload is hydrated into the
  // app's Relay store instead. TanStack Router exposes its app context via
  // window.__TSR_ROUTER__ during startup; capture that assignment and read
  // every GraphQL payload as Relay normalizes it. This is the same data the
  // page itself uses to display the media, so it also covers protected and
  // age-restricted content the user is allowed to view.
  const hookedRelayEnvironments = new WeakSet()

  function hookRelayEnvironment(env) {
    if (!env || typeof env !== 'object') return
    if (hookedRelayEnvironments.has(env)) return
    if (typeof env._normalizeResponse !== 'function') return

    hookedRelayEnvironments.add(env)
    const originalNormalize = env._normalizeResponse
    env._normalizeResponse = function (response, selector, ...args) {
      try {
        if (response && response.data && typeof response.data === 'object') {
          processJsonData(response.data)
        }
      } catch (e) {
        // Never interfere with the app's Relay environment.
      }
      return originalNormalize.call(this, response, selector, ...args)
    }
  }

  function captureRouter(router) {
    if (!router || !router.routesById || !router.options || !router.options.context) return

    try {
      hookRelayEnvironment(router.options.context.relayEnvironment)
    } catch (e) {
      // ignore
    }

    try {
      const originalUpdate = router.update
      if (typeof originalUpdate === 'function' && !originalUpdate.__tmaWrapped) {
        const wrappedUpdate = function (...args) {
          const result = originalUpdate.apply(this, args)
          try {
            hookRelayEnvironment(router.options.context.relayEnvironment)
          } catch (e) {
            // ignore
          }
          return result
        }
        wrappedUpdate.__tmaWrapped = true
        router.update = wrappedUpdate
      }
    } catch (e) {
      // ignore
    }
  }

  try {
    let routerValue
    Object.defineProperty(window, '__TSR_ROUTER__', {
      configurable: true,
      enumerable: true,
      get() {
        return routerValue
      },
      set(value) {
        routerValue = value
        try {
          captureRouter(value)
        } catch (e) {
          // ignore
        }
      }
    })
  } catch (e) {
    // Some builds may not expose the router; fetch/XHR interception and the
    // public syndication fallback still work.
  }

  // ---------------------------------------------------------------- fetch ----
  const originalFetch = window.fetch
  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      const promise = originalFetch.apply(this, args)
      try {
        const url = getRequestUrl(args[0])
        if (shouldIntercept(url)) {
          promise.then((response) => {
            try {
              if (!response || response.status < 200 || response.status >= 300) return
              const contentType = (response.headers.get('content-type') || '').toLowerCase()
              if (contentType && !contentType.includes('json')) return
              // clone immediately, before the app consumes the body
              const copy = response.clone()
              copy.text().then((text) => handleJsonText(url, text)).catch(() => {})
            } catch (e) {
              // ignore
            }
          }).catch(() => {})
        }
      } catch (e) {
        // Never break the page's fetch.
      }
      return promise
    }
  }

  // ------------------------------------------------------------------ XHR ----
  const originalXHROpen = XMLHttpRequest.prototype.open
  const originalXHRSend = XMLHttpRequest.prototype.send

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try {
      this.__tmaUrl = url
    } catch (e) {
      // ignore
    }
    return originalXHROpen.call(this, method, url, ...rest)
  }

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      try {
        const url = getRequestUrl(this.responseURL || this.__tmaUrl)
        if (!shouldIntercept(url)) return
        if (this.responseType === '' || this.responseType === 'text') {
          handleJsonText(url, this.responseText)
        } else if (this.responseType === 'json' && this.response && typeof this.response === 'object') {
          processJsonData(this.response)
        }
      } catch (e) {
        // ignore
      }
    })
    return originalXHRSend.apply(this, args)
  }
})()
