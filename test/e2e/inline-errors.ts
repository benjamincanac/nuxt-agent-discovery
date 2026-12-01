import { request as httpRequest } from 'node:http'
import { describe, expect, it } from 'vitest'
import { fetch, url } from '@nuxt/test-utils/e2e'
import { BROWSER_ACCEPT, CLAUDE_BOT, MARKDOWN_CONTENT_TYPE, MARKDOWN_VARY } from './expected'

/** `fetch()` replaces `Sec-Fetch-Mode` and always sends an `Accept`, so the bare cases go through `node:http`. */
function request(path: string, headers: Record<string, string> = {}): Promise<{ status: number, headers: Record<string, string | string[] | undefined>, body: string }> {
  return new Promise((resolve, reject) => {
    httpRequest(url(path), { headers }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => (body += chunk))
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }))
    }).on('error', reject).end()
  })
}

/**
 * Page errors the Nuxt renderer answers itself, with `inlineErrorRendering`,
 * which Nitro's error handlers never see. Run against the same app on each
 * Nitro, since the two hand the response over differently.
 */
export function describeInlineErrors(nitroMajor: 2 | 3): void {
  describe(`inline error rendering on Nitro ${nitroMajor}`, () => {
    it(`runs on Nitro ${nitroMajor}`, async () => {
      expect(await fetch('/nitro').then(response => response.json())).toEqual({ major: nitroMajor })
    })

    it.each([
      ['curl\'s `*/*`', { accept: '*/*' }],
      ['no `Accept` at all', {}],
      ['an agent user agent', { 'user-agent': CLAUDE_BOT }],
      ['`Accept: text/markdown`', { accept: 'text/markdown' }]
    ])('answers a missing page with the markdown body for %s', async (_name, headers) => {
      const response = await request('/missing', headers)

      expect(response.status).toBe(404)
      expect(response.headers['content-type']).toBe(MARKDOWN_CONTENT_TYPE)
      expect(response.headers.vary).toBe(MARKDOWN_VARY)
      expect(response.headers['cache-control']).toBe('no-cache')
      expect(response.body).toContain('# 404 Page Not Found')
      expect(response.body).toContain('`/missing`')
    })

    it('answers an unknown URL under `/_` with the markdown body', async () => {
      const response = await request('/__probe-404', { accept: 'text/markdown' })

      expect(response.status).toBe(404)
      expect(response.headers['content-type']).toBe(MARKDOWN_CONTENT_TYPE)
    })

    it('leaves a browser the HTML error page', async () => {
      const response = await request('/missing', { 'accept': BROWSER_ACCEPT, 'sec-fetch-mode': 'navigate' })

      expect(response.status).toBe(404)
      expect(response.headers['content-type']).toContain('text/html')
      expect(response.body).toContain('Error 404')
    })

    it('leaves a page answering 404 on its own as HTML', async () => {
      const response = await request('/soft', { accept: '*/*' })

      expect(response.status).toBe(404)
      expect(response.headers['content-type']).toContain('text/html')
      expect(response.body).toContain('Soft 404')
    })

    it('leaves a page answering 404 after its data failed as HTML', async () => {
      const response = await request('/masked', { accept: '*/*' })

      expect(response.status).toBe(404)
      expect(response.headers['content-type']).toContain('text/html')
      expect(response.body).toContain('Masked 404')
    })
  })
}
