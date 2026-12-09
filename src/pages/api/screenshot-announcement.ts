import type { APIRoute } from 'astro'
import { withPage } from '@/lib/headless-browser'
import { renderLocale } from '@/lib/render-locale'

// Генерирует скриншот ОДНОЙ карточки анонса через изолированную страницу
// /announcements/render/[id] (не живую /announcements) - карточка там
// единственный элемент на странице, без ленты/фильтров/reflow от соседних
// lazy-картинок. Раньше скриншотили карточку прямо в ленте - под нагрузкой
// на проде соседние карточки догружались, пока Chromium скроллил целевую в
// viewport, и сдвигали её ПОСЛЕ того, как Playwright уже вычислил
// прямоугольник для скриншота -> обрезанные/съехавшие кадры (фидбек
// 2026-08-07). Разметка /announcements/render/[id] переиспользует ТОТ ЖЕ
// компонент AnnouncementCard.astro, что и живая лента - карточка на сайте и
// в боте не расходятся.
export const GET: APIRoute = async ({ url }) => {
  const id = url.searchParams.get('id')
  if (!id) {
    return new Response('Missing id param', { status: 400 })
  }
  // week=1|2 - снять одну неделю спринта вместо всей доски (см.
  // AnnouncementCard week-проп). Прокидывается в render-страницу как есть.
  const weekParam = url.searchParams.get('week')
  const week = weekParam === '1' || weekParam === '2' ? weekParam : null
  // Прогноз магазина/«скоро в игре» - доска офферов. Юзер: FHD-ширина (8
  // мелких колонок) хуже, чем «крупные плитки» на телефоне - вернули к
  // ~900px (render-страница). Viewport с БОЛЬШИМ запасом по обеим осям:
  // page.screenshot({clip}) НЕ выходит за viewport, а доска высокая (~1300+)
  // и раньше её резало и справа, и снизу (фидбек 2026-09-05).
  const isForecast = id.startsWith('shopForecast-') || id.startsWith('dailyNews-')
  // Обменник (2026-09-16): 3 зала × до 3 записей + шапки - карточка выше
  // дефолтных 1000px (юзер поймал живьём - блок Анализатора тайны не влезал
  // и обрезался). Запас с той же логикой, что у forecast - клип клампится
  // по viewport в обе стороны, лучше с запасом, чем резать снизу молча.
  const isExchange = id.startsWith('exchange-')
  // Синтетический рендер бокса/пака из "Сегодня в магазине" (build-daily-
  // digest.ts, см. render/[id].astro) - дроп-лист может быть большим (живой
  // пример: 38 мутантов в пуле "Усиленный контейнер «Ранение»"), дефолтных
  // 1000px не хватает - та же проблема, что у forecast/exchange выше.
  const isBoxRender = id.startsWith('box-render-')
  const viewport = isForecast
    ? { width: 1400, height: 5000 }
    : isExchange
      ? { width: 900, height: 1800 }
      : isBoxRender
        ? { width: 800, height: 2600 }
        : { width: 800, height: 1000 }

  // Хардкод, не url.origin: см. комментарий в screenshot.ts (SSRF через Host).
  // lang=en - английская карточка (рендер-страница читает ?lang=).
  const lang = renderLocale(url.searchParams.get('lang'))
  const query = new URLSearchParams()
  if (week) query.set('week', week)
  if (lang !== 'ru') query.set('lang', lang)
  const qs = query.toString()
  const pageUrl = `https://archivist-library.com/announcements/render/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`

  try {
    return await withPage(viewport, async (page) => {
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })

      const selector = 'article.card'
      await page.waitForSelector(selector, { timeout: 12000, state: 'attached' })
      await page.evaluate(() => document.fonts.ready)

      // Страница рендерит только эту карточку (не живая лента) - можно смело
      // форсить eager на ВСЕ картинки, не только внутри selector.
      await page.evaluate(() => {
        document
          .querySelectorAll('img[loading="lazy"]')
          .forEach((img) => img.setAttribute('loading', 'eager'))
      })

      // .complete у <img> становится true и при ОШИБКЕ загрузки, не только при
      // успехе - проверка только на complete раньше пропускала битые картинки
      // в готовый скриншот молча (фидбек 2026-08-07: незагруженные иконки на
      // проде). Ждём complete + naturalWidth>0 (успешная отрисовка) для КАЖДОЙ
      // картинки с непустым src.
      const allLoaded = await page
        .waitForFunction(
          () => {
            const imgs = Array.from(document.querySelectorAll('img'))
            return imgs.every((i) => {
              const img = i as HTMLImageElement
              if (!img.getAttribute('src')) return true
              return img.complete && img.naturalWidth > 0
            })
          },
          { timeout: 15000 },
        )
        .then(() => true)
        .catch(() => false)

      if (!allLoaded) {
        // Одна фактическая попытка реанимировать зависшие картинки - сброс src
        // форсит повторный запрос к CDN (частая причина - холодный кэш, не
        // настоящая 404), затем короткое повторное ожидание.
        await page.evaluate(() => {
          document.querySelectorAll('img').forEach((img) => {
            const el = img as HTMLImageElement
            if (el.getAttribute('src') && (!el.complete || el.naturalWidth === 0)) {
              const src = el.src
              el.src = ''
              el.src = src
            }
          })
        })
        await page
          .waitForFunction(
            () => {
              const imgs = Array.from(document.querySelectorAll('img'))
              return imgs.every((i) => {
                const img = i as HTMLImageElement
                if (!img.getAttribute('src')) return true
                return img.complete && img.naturalWidth > 0
              })
            },
            { timeout: 8000 },
          )
          .catch(() => {})
      }

      // Vercel Toolbar (виджет фидбека, инжектится скриптом с vercel.live
      // независимо от нашего кода) рисуется fixed-элементом поверх низа
      // страницы - в скриншот бинго попадали его пиксели (фидбек 2026-08-08).
      await page.evaluate(() => {
        document
          .querySelectorAll('[id*="vercel" i], [class*="vercel" i], iframe[src*="vercel.live"]')
          .forEach((el) => el.remove())
      })

      await page.waitForTimeout(150)

      const card = await page.$(selector)
      if (!card) {
        return new Response('Announcement card not found', { status: 404 })
      }
      // page.screenshot({clip}) вместо card.screenshot() (ElementHandle.screenshot
      // не принимает clip) - кэпим высоту 2600 CSS-px, чтобы огромный box-дроплист
      // не дал абсурдно вытянутый PNG (Telegram отклонит по соотношению сторон).
      // Клампим clip ПО ФАКТИЧЕСКОМУ VIEWPORT по обеим осям: page.screenshot({clip})
      // НЕ выходит за viewport, всё что за краем режется молча (фидбек 2026-09-05:
      // доску прогноза резало и справа, и снизу при viewport 800x1000).
      const bbox = await card.boundingBox()
      if (!bbox) {
        return new Response('Announcement card has no layout box', { status: 500 })
      }
      const buffer = (await page.screenshot({
        type: 'png',
        clip: {
          x: bbox.x,
          y: bbox.y,
          width: Math.min(bbox.width, viewport.width - bbox.x),
          height: Math.min(bbox.height, 2600, viewport.height - bbox.y),
        },
      })) as Buffer

      return new Response(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=3600, s-maxage=3600',
        },
      })
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[Screenshot-Announcement]', message)
    return new Response(`Screenshot error: ${message}`, { status: 500 })
  }
}
