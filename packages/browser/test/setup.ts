// Preloaded by bunfig.toml: a DOM (happy-dom) for the tests that need one. Pure tests don't touch it.
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// The proxy tests run with the runtime's own fetch classes, as on a server: happy-dom's, like a browser's, drop
// Cookie from requests and Set-Cookie from responses, which would hide exactly what those tests check.
;(globalThis as Record<string, unknown>).__serverFetch = { Request, Response, Headers }

if (typeof document === 'undefined') GlobalRegistrator.register({
    url: 'https://shop.example.com/',
    width: 1280,
    height: 800,
    settings: { enableIframePageLoading: true }, // rrweb reads untainted prototypes from an about:blank iframe
  })
