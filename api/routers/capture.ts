import express, { type NextFunction, type Request, type Response } from 'express'
import debugModule from 'debug'
import * as headerFooter from '../utils/header-footer.ts'
import * as pageUtils from '../utils/page.ts'
import * as animationUtils from '../utils/animation.ts'
import { createTimer } from '../utils/timer.ts'
import { createSemaphore } from '../utils/semaphore.ts'
import { createReportCollector } from '../utils/report.ts'
import { reportText } from '../utils/report-text.ts'
import config from '#config'
import { assertReqInternalSecret, httpError, reqHost, reqIsInternal, reqSession } from '@data-fair/lib-express'
import type { PaperFormat, PDFOptions } from 'puppeteer'

const debug = debugModule('capture')

// /inspect renders are expensive, a small number of them run at the same time (each one then takes
// a capture slot like the other routes)
const inspectSemaphore = createSemaphore(config.inspectConcurrency, config.queue)

export const router = express.Router()

// aborted when the client closes the request before its response is sent (a proxy timeout, a
// user who left): the capture is dropped instead of being rendered for nobody
const clientSignal = (res: Response) => {
  const controller = new AbortController()
  if (res.destroyed) controller.abort()
  else res.on('close', () => { if (!res.writableFinished) controller.abort() })
  return controller.signal
}

async function auth (req: Request, res: Response, next: NextFunction) {
  if (config.privateDirectoryUrl) {
    const user = reqSession(req).user
    if (!user) assertReqInternalSecret(req, config.secretKeys.capture)
  } else {
    if (config.secretKeys.capture) assertReqInternalSecret(req, config.secretKeys.capture)
  }

  const target = req.query.target
  if (typeof target !== 'string') return res.status(400).send('parameter "target" is required')

  let securedSameHost = false

  if (config.onlySameHost) {
    let targetHost
    try {
      targetHost = new URL(target).host
    } catch (err: any) {
      return res.status(400).send('Failed to parse target url ' + err.message)
    }

    // this provides compatibility with old mode where onlySameHost was compared to a single "publicUrl"
    // now we prefer using x-forwarded-host for multi-domain usage
    if (config.publicUrl && reqIsInternal(req)) {
      securedSameHost = targetHost === new URL(config.publicUrl).host
    } else {
      const captureHost = config.useHostHeader ? req.get('host') : reqHost(req)
      securedSameHost = targetHost === captureHost
    }

    if (!securedSameHost) {
      debug(`[${target}] NOT on same host as capture service, reject`)
      return res.status(400).send('Only same host targets are accepted')
    }
  }

  if (securedSameHost && req.cookies && Object.keys(req.cookies).length && req.query.cookies !== 'false') {
    debug(`[${target}] transmit cookies`)
    req.cookies = Object.keys(req.cookies).map(name => ({ name, value: req.cookies[name], url: target })) as any
  } else {
    debug(`[${target}] do not transmit cookies`)
    req.cookies = []
  }
  next()
}

router.get('/screenshot', auth, async (req, res, next) => {
  const target = req.query.target
  if (typeof target !== 'string') throw httpError(400, 'invalid target')
  debug(`[${target}] capture screenshot`)

  const lang = req.query.lang
  if (lang && typeof lang !== 'string') throw httpError(400, 'invalid lang')

  const timezone = req.query.timezone
  if (timezone && typeof timezone !== 'string') throw httpError(400, 'invalid timezone')

  let type
  if (typeof req.query.type === 'string') type = req.query.type
  if (!type && typeof req.query.filename === 'string' && req.query.filename.endsWith('.gif')) type = 'gif'
  if (!type) type = 'png'

  const timer = createTimer(req.originalUrl, type)

  let width, height
  try {
    width = typeof req.query.width === 'string' ? parseInt(req.query.width) : 800
    height = typeof req.query.height === 'string' && req.query.height !== 'auto' ? parseInt(req.query.height) : 450
  } catch (err: any) {
    return res.status(400).send(err.message)
  }
  if (req.query.height === 'auto') height = Math.round(width / 10)
  if (width > 3000) return res.status(400).send('width too large')
  if (height > 3000) return res.status(400).send('height too large')

  await pageUtils.withPage(
    target,
    lang,
    timezone,
    req.cookies,
    { width, height },
    type === 'gif',
    timer,
    `Failed to take screenshot of page "${target}" before timeout`,
    async ({ page, animationActivated }) => {
      debug(`[${target}] page is opened`)
      if (animationActivated) {
        debug(`take gif screenshot ${target}`)
        const buffer = await animationUtils.capture(target, page, width, height)
        timer.step('capture-animation')
        timer.type = 'gif'
        res.type('gif')
        if (typeof req.query.filename === 'string') res.attachment(req.query.filename.replace('.png', '.gif'))
        res.send(buffer)
      } else {
        // a gif was asked from a page that does not support animation: a png is returned
        const imageType = (type === 'jpg' || type === 'jpeg') ? 'jpeg' : 'png'
        const extension = imageType === 'jpeg' ? type : 'png'
        const fullPage = req.query.height === 'auto'
        // png encoding runs on the browser's main thread, shared by all captures: the large
        // captures are encoded for speed (cf benchmark/FINDINGS.md)
        const optimizeForSpeed = imageType === 'png' && (fullPage || width * height > config.pngFastEncodingPixels)
        const buffer = await page.screenshot({ fullPage, type: imageType, optimizeForSpeed })
        debug(`[${target}] ${imageType} screenshot is taken`)
        timer.type = imageType
        if (req.query.timer === 'true') {
          res.send(timer.times)
        } else {
          res.type(extension)
          if (typeof req.query.filename === 'string') res.attachment(req.query.filename.replace(/\.(gif|png|jpe?g)$/, '.' + extension))
          res.send(buffer)
        }
      }
    },
    undefined,
    clientSignal(res)
  )
  timer.finish()
})

router.get('/print', auth, async (req, res, next) => {
  const target = req.query.target
  if (typeof target !== 'string') throw httpError(400, 'invalid target')
  debug(`[${target}] print page`)

  const type = typeof req.query.type === 'string' ? req.query.type : 'pdf'
  if (!['html', 'pdf'].includes(type)) return res.status(400).send('supported types are "pdf" and "html"')

  const lang = req.query.lang
  if (lang && typeof lang !== 'string') throw httpError(400, 'invalid lang')

  const timezone = req.query.timezone
  if (timezone && typeof timezone !== 'string') throw httpError(400, 'invalid timezone')

  const timer = createTimer(req.originalUrl, type)

  await pageUtils.withPage(
    target,
    lang,
    timezone,
    req.cookies,
    undefined,
    false,
    timer,
    `Failed to make ${type} print of page "${target}" before timeout`,
    async ({ page }) => {
      debug(`[${target}] page is opened`)
      if (type === 'pdf') {
        const landscape = req.query.landscape === 'true'
        const showFooter = typeof req.query.footer === 'string'
        const footer = (req.query.footer === 'true' || typeof req.query.footer !== 'string') ? '' : req.query.footer
        const pageRanges = typeof req.query.pageRanges === 'string' ? req.query.pageRanges : ''
        const format = (req.query.format && typeof req.query.format === 'string' ? req.query.format : 'A4') as PaperFormat
        const left = req.query.left && typeof req.query.left === 'string' ? req.query.left : '1.5cm'
        const right = req.query.right && typeof req.query.right === 'string' ? req.query.right : '1.5cm'
        const top = req.query.top && typeof req.query.top === 'string' ? req.query.top : '1.5cm'
        const bottom = req.query.bottom && typeof req.query.bottom === 'string' ? req.query.bottom : '1.5cm'
        const pdfOptions: PDFOptions = {
          landscape,
          pageRanges,
          format,
          margin: { left, right, top, bottom },
          printBackground: true
        }
        if (showFooter) {
          pdfOptions.displayHeaderFooter = true
          pdfOptions.headerTemplate = ' '
          pdfOptions.footerTemplate = headerFooter.footer(footer)
        }
        const buffer = await page.pdf(pdfOptions)
        timer.step('print-pdf')
        debug(`[${target}] PDF print is taken`)
        res.type('pdf')
        if (typeof req.query.filename === 'string') res.attachment(req.query.filename)
        res.send(buffer)
      } else if (type === 'html') {
        const buffer = await page.content()
        timer.step('print-html')
        debug(`[${target}] HTML print is taken`)
        if (typeof req.query.filename === 'string') res.attachment(req.query.filename)
        res.send(buffer.toString())
      }
    },
    undefined,
    clientSignal(res)
  )
  timer.finish()
})

const desktopViewport = { width: 1280, height: 800 }
const mobileViewport = { width: 390, height: 844, isMobile: true, hasTouch: true }
const maxFullPageHeight = 3000

const viewportDimension = (value: unknown, fallback: number) => {
  if (value === undefined) return fallback
  const parsed = typeof value === 'string' ? parseInt(value) : NaN
  if (!(parsed > 0 && parsed <= 3000)) throw httpError(400, 'invalid width or height')
  return parsed
}

// internal only: used by data-fair and portals so that agents can see what they configured
router.get('/inspect', async (req, res) => {
  // a secret of its own: setting it does not lock /screenshot and /print, that public clients call
  if (!config.secretKeys.inspect) throw httpError(501, 'inspect is disabled, it needs SECRET_INSPECT')
  assertReqInternalSecret(req, config.secretKeys.inspect)

  const target = req.query.target
  if (typeof target !== 'string') throw httpError(400, 'parameter "target" is required')
  let targetUrl
  try {
    targetUrl = new URL(target)
  } catch (err: any) {
    throw httpError(400, 'Failed to parse target url ' + err.message)
  }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') throw httpError(400, 'target must be an http or https url')
  debug(`[${target}] inspect`)

  const lang = req.query.lang
  if (lang && typeof lang !== 'string') throw httpError(400, 'invalid lang')
  const timezone = req.query.timezone
  if (timezone && typeof timezone !== 'string') throw httpError(400, 'invalid timezone')

  const mobile = req.query.mobile === 'true'
  const fullPage = req.query.fullPage === 'true'
  const viewport = mobile
    ? mobileViewport
    : { width: viewportDimension(req.query.width, desktopViewport.width), height: viewportDimension(req.query.height, desktopViewport.height) }

  // the page may POST its own error diagnosis there, it is reported instead of being sent
  const declaredErrorUrl = req.query.declaredErrorUrl
  if (declaredErrorUrl !== undefined) {
    if (typeof declaredErrorUrl !== 'string' || !URL.canParse(declaredErrorUrl)) throw httpError(400, 'invalid declaredErrorUrl')
    if (!pageUtils.isSameHost(declaredErrorUrl, target)) throw httpError(400, 'declaredErrorUrl must be on the host of target')
  }
  // the same for the applications embedded in the page, a repeatable parameter
  const embeddedErrorUrls = req.query.embeddedErrorUrl === undefined ? [] : [req.query.embeddedErrorUrl].flat()
  for (const url of embeddedErrorUrls) {
    if (typeof url !== 'string' || !URL.canParse(url)) throw httpError(400, 'invalid embeddedErrorUrl')
    if (!pageUtils.isSameHost(url, target)) throw httpError(400, 'embeddedErrorUrl must be on the host of target')
  }

  const cookies = Object.keys(req.cookies ?? {}).map(name => ({ name, value: req.cookies[name], url: target })) as any
  const timer = createTimer(req.originalUrl, 'inspect')

  let collector: ReturnType<typeof createReportCollector> | undefined
  const signal = clientSignal(res)
  // the client may leave while waiting for a slot: the signal drops the render
  await inspectSemaphore.run(async () => {
    await pageUtils.withPage(
      target,
      lang,
      timezone,
      cookies,
      viewport,
      false,
      timer,
      `Failed to inspect page "${target}" before timeout`,
      async ({ page, ready }) => {
        const report = await collector!.finish(ready)
        // the base64 string of the browser as is: decoding it to bytes to encode it back to base64
        // would only copy megabytes on the main thread
        let data
        if (fullPage) {
          const height = await page.evaluate(() => document.documentElement.scrollHeight)
          data = await page.screenshot({ encoding: 'base64', captureBeyondViewport: true, optimizeForSpeed: true, clip: { x: 0, y: 0, width: viewport.width, height: Math.min(height, maxFullPageHeight) } })
        } else {
          data = await page.screenshot({ encoding: 'base64' })
        }
        timer.type = 'inspect'
        res.json({ image: { data, mediaType: 'image/png' }, text: reportText(report), report })
      },
      {
        onPage: page => { collector = createReportCollector(page, target) },
        declaredErrorUrl,
        onDeclaredError: body => collector?.declareError(body),
        embeddedErrorUrls: embeddedErrorUrls as string[],
        onEmbeddedError: (url, body) => collector?.declareEmbeddedError(url, body)
      },
      signal
    )
  }, signal).catch(err => { throw pageUtils.slotError(err) })
  timer.finish()
})
