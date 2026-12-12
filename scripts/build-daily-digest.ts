// Ежедневный дайджест обновлений в публичный Telegram-канал - заменяет
// поштучный кросс-пост (удалён, см. комментарий в build-announcements.ts).
// Один пост в день, картинками, не текстом - через /api/screenshot-announcement
// (тот же AnnouncementCard.astro, что живая лента), дайджест просто собирает
// готовые картинки в один Telegram-альбом, вместо того чтобы изобретать второй
// текстовый формат (юзер 2026-11-22: "чисто текстом полная хуйня, нужен
// именно визуал - по сути большинство уже есть же").
//
// Область (юзер 2026-11-25, после фидбека Жени): ТОЛЬКО 'todayShop' (срез
// сегодняшних офферов шопа) + exchange + pvp + evoDiscount + madnessDiscount
// (exchange вернули тем же днём позже - "обменники(все)"). Раньше сюда же шли
// mutant/skin/token/bingo/box/reactor/raid/ladder/eventLadder/eventQuests -
// убраны целиком: mutant/skin и так уже в announcements.json и на
// /announcements, а бинго-скрин дублировал ту же карточку мутанта ВНУТРИ
// одного поста (Женя: "скрины бинго в целом лишнее").
//
// Источник - announcements.json (поле date = когда пайплайн увидел запись,
// это уже и есть "сегодня" в нужном смысле). Ничего не детектит заново -
// чистая агрегация того, что часовые детекторы и так насобирали за день.
// rebalance никогда не попадает (человек ведёт вручную, как и раньше).
//
// Тайминг: часовой воркфлоу ходит 10:00-15:00 МСК - этот скрипт гоняется на
// КАЖДОМ прогоне, но реально отправляет только на прогоне, где МСК-час >= 13
// (первый в окне на этот час), и только один раз за календарный МСК-день
// (маркер scripts/digest-last-sent.json). Женя 2026-11-25 настоял на времени
// ~13:10 МСК (не 15:00, как было) - прогон 13:00 перенесён на 13:10 в
// VPS-cron (вне репо, см. mgg-site-ops/README.md), чтобы дать серверной
// ротации шопа (новый день = 10:00 UTC = 13:00 МСК) несколько минут
// устояться перед скрейпом. Если именно этот прогон упадёт/пропустится
// платформой - следующий прогон того же дня (14:00/15:00) тоже удовлетворяет
// ">= 13" и подхватит (маркер ещё не стоит), просто позже; совсем без
// прогонов в этот день - дайджест теряется без дожима на завтра (та же
// философия, что у остальных необогащающих шагов пайплайна - не критический
// путь). --dry-run печатает, что было бы отправлено, не шлёт и не трогает
// маркер - для ручной проверки формата перед первым боевым включением.
import fs from 'node:fs/promises'
import path from 'node:path'
import { runMain } from './lib/run-main'
import { selectTodayShopItems, shopOfferSpecimenId } from '../src/lib/today-shop-items'
import type { PackMutantEntry } from '../src/lib/announcement-schema'
import {
  buildPanelData,
  normalizeMutant,
  orbBuildsFor,
  orbIdsFromBuild,
} from '../src/lib/stats/panel-data'
import { renderStatsCard } from '../src/lib/stats/telegram-card-render'
import orbsRaw from '../src/data/materials/orbs.json'
import materialsRaw from '../src/data/materials/material.json'
import obtainRaw from '../src/data/mutants/obtain.json'

const ROOT = process.cwd()
// DIGEST_SITE_ORIGIN - только для ручных тестов вне CI: archivist-library.com
// идёт через гео-сплит-DNS на relay, недоступный из некоторых песочниц/сетей,
// тот же деплой на *.vercel.app отвечает напрямую. В реальном воркфлоу не
// задаётся - там всегда прод-домен.
const SITE_ORIGIN = process.env.DIGEST_SITE_ORIGIN ?? 'https://archivist-library.com'
const MARKER_PATH = path.join(ROOT, 'scripts/digest-last-sent.json')
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000
const MAX_ALBUM_SIZE = 10
const SEND_AT_MSK_HOUR = 13

interface AnnouncementItemLike {
  id: string
  name?: string
  exactDateStart?: string | null
  specimenId?: string | null
  pvpRewardTiers?: { tier: number; items: { amount: number; id: string }[] }[]
  // Специмены ВНУТРИ пака (shopitems.xml ArticleItem, см. detect-shop-forecast.ts) -
  // оригинальный регистр (Specimen_BA_09), не lowercase. С 2026-12-10 запись
  // бывает объектом {id, star?, skin?} (announcement-schema.ts::PackMutantEntry),
  // не только голой строкой - см. packMutantId() ниже.
  packMutants?: PackMutantEntry[]
  // Не-мутантские награды пака/адвент-бокса (ресурсы/сферы) - см. detect-shop-forecast.ts.
  packRewards?: { name: string; type: string; amount: number }[]
  // Цена оффера - нужна для вердикта прямой покупки мутанта (см. mutantVerdict):
  // серебряная цена меняет вердикт слабого тира, см. комментарий у SILVER_EXEMPT_TYPES.
  price?: { amount: number; type: 'hardcurrency' | 'softcurrency' | 'usd' } | null
}
interface AnnouncementLike {
  id: string
  date: string
  category: string
  title: string
  items: AnnouncementItemLike[]
}

async function readJson<T>(p: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(p, 'utf-8')) as T
  } catch {
    return fallback
  }
}

const mskDate = (d: Date) => new Date(d.getTime() + MSK_OFFSET_MS)
const mskDateKey = (d: Date) => mskDate(d).toISOString().slice(0, 10)
const mskHour = (d: Date) => mskDate(d).getUTCHours()

const RU_MONTHS = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
]
const ruDateLabel = (d: Date) => {
  const m = mskDate(d)
  return `${m.getUTCDate()} ${RU_MONTHS[m.getUTCMonth()]}`
}

// Порядок карточек в альбоме - todayShop первым (Женя 2026-11-25: "последний
// скрин в посте по сути должен быть первым" - раньше был последним). exchange
// возвращён в область 2026-11-25 (Женя настоял: "обменники(все)"). box
// возвращён 2026-12-06 (Женя: отдельно просит скрины боксов) - сразу после
// todayShop, рядом с паками/мутантами из того же магазина.
const CATEGORY_ORDER = ['todayShop', 'box', 'exchange', 'pvp', 'evoDiscount', 'madnessDiscount']
const CATEGORY_ICON: Record<string, string> = {
  exchange: '💱',
  pvp: '🥊',
  evoDiscount: '🧪',
  madnessDiscount: '🎡',
  todayShop: '🛒',
  box: '📦',
}
const CATEGORY_LABEL: Record<string, string> = {
  exchange: 'Обменники',
  pvp: 'ПвП',
  evoDiscount: 'Скидка на эво',
  madnessDiscount: 'Скидка на рулетку',
  todayShop: 'Сегодня в магазине',
  box: 'Боксы',
}
// Хэштег на категорию, виден в подписи внизу поста - для поиска по каналу
// (юзер 2026-11-23, по образцу его же канала mutants_mgg_fb: там один тег на
// пост; у нас один пост = много категорий, поэтому список тегов, не один).
const CATEGORY_HASHTAG: Record<string, string> = {
  exchange: '#MGGchange',
  pvp: '#MGGPvP',
  evoDiscount: '#MGGdiscount',
  madnessDiscount: '#MGGdiscount',
  todayShop: '#MGGshop',
  box: '#MGGshop',
}

// --- Вердикт-движок подписи (юзер 2026-11-23, брейншторм по образцу его
// собственного канала mutants_mgg_fb - он там админ, вердикты - его реальные
// игровые правила, не придуманные):
// т1/т2 - берём 100%; т3 - "подойдёт новичкам, но слабее остальных"; т4 или
// тира на сайте нет - неиграбелен, не берём; плюс отдельно - "кроет
// плав/кузню" (мутант нужен для Златокузни/Золотоплавильни, см.
// computeGoldCoverage - порт того же алгоритма, что уже считает это на
// /bingo, BingoPage.astro::getBingoLayout/goldSources).
interface MutantLite {
  name: string
  tier: string | null
}
let mutantsById: Map<string, MutantLite> = new Map()
let goldCoverage: Set<string> = new Set()
let boxIds: Set<string> = new Set()
// obtain.json (ключ - specimenId в оригинальном регистре) -> список путей
// получения {type, where, ...}. Нужен только для SILVER_EXEMPT_TYPES ниже
// (вердикт серебряной покупки, см. mutantVerdict).
let obtainTypesById: Map<string, Set<string>> = new Map()
// Полные записи мутантов (не урезанный MutantLite) - нужны только для
// Satori-карточки пак-мутантов (buildPanelData хочет весь объект).
let mutantsRawById: Map<string, any> = new Map()

async function loadVerdictData(): Promise<void> {
  // any - полная запись мутанта нужна как есть (buildPanelData принимает
  // rawMutant: any), доставать из неё только name/tier для MutantLite ниже.
  const mutants = await readJson<any[]>('src/data/mutants/mutants.json', [])
  mutantsById = new Map(
    mutants.map((m) => [m.id.toLowerCase(), { name: m.name, tier: m.tier ?? null }]),
  )
  mutantsRawById = new Map(mutants.map((m) => [m.id.toLowerCase(), m]))

  interface BingoLike {
    mutants: { specimenId: string }[]
    rewards: { name: string; amount: number; type: string }[]
    columns?: number
  }
  const bingos = await readJson<BingoLike[]>('src/data/bingos.json', [])
  const GOLD_BUILDING_IDS = ['Building_HC_2', 'Building_HC_1']
  const covering = new Set<string>()
  for (const b of bingos) {
    const count = b.mutants.length
    let cols = b.columns || Math.ceil(Math.sqrt(count))
    if (count === 12 && !b.columns) cols = 4
    const rows = Math.ceil(count / cols)
    const expectedWithCompletion = rows + cols + 1
    const expectedNoCompletion = rows + cols
    const hasCompletion = b.rewards.length === expectedWithCompletion
    const hasLineRewards = hasCompletion || b.rewards.length === expectedNoCompletion
    if (!hasLineRewards) continue
    const rowRewards = b.rewards.slice(0, rows)
    const colRewards = b.rewards.slice(rows, rows + cols)
    const completionReward = hasCompletion ? b.rewards[b.rewards.length - 1] : null
    rowRewards.forEach((rw, r) => {
      if (GOLD_BUILDING_IDS.includes(rw.name)) {
        b.mutants
          .slice(r * cols, (r + 1) * cols)
          .forEach((m) => covering.add(m.specimenId.toLowerCase()))
      }
    })
    colRewards.forEach((rw, c) => {
      if (GOLD_BUILDING_IDS.includes(rw.name)) {
        b.mutants
          .filter((_, i) => i % cols === c)
          .forEach((m) => covering.add(m.specimenId.toLowerCase()))
      }
    })
    if (completionReward && GOLD_BUILDING_IDS.includes(completionReward.name)) {
      b.mutants.forEach((m) => covering.add(m.specimenId.toLowerCase()))
    }
  }
  goldCoverage = covering

  // boxIds - для todayShop: сундуки/паки лежат в том же дневном пуле шопа, что
  // и специмены (найдено 2026-11-25: "Mystery_Cyberweek_2026" подтверждён в
  // shopForecast с exactDateStart 29.11 - попадёт в "Сегодня в магазине" как
  // обычный оффер) - без этой проверки "скам"-предостережение (раньше жившее
  // только в отдельной категории 'box', теперь убранной из дайджеста) для них
  // тихо пропадало бы.
  const boxes = await readJson<{ itemId: string }[]>('src/data/boxes.json', [])
  boxIds = new Set(boxes.map((b) => b.itemId.toLowerCase()))

  obtainTypesById = new Map(
    Object.entries(obtainRaw as Record<string, { type: string }[]>).map(([id, entries]) => [
      id.toLowerCase(),
      new Set(entries.map((e) => e.type)),
    ]),
  )
}

function tierBucket(tier: string | null | undefined): '12' | '3' | '4none' {
  if (!tier) return '4none'
  if (tier.startsWith('1') || tier.startsWith('2')) return '12'
  if (tier.startsWith('3')) return '3'
  return '4none'
}

function tierVerdictText(bucket: '12' | '3' | '4none'): string {
  if (bucket === '12') return 'играбелен, берём'
  if (bucket === '3') return 'подойдёт новичкам, но слабее остальных'
  return 'неиграбелен, не берём'
}

// Пути получения, которые "перебивают" серебряную рекомендацию ниже - юзер
// 2026-12-09 (слова Жени): "если мут за серебро продаётся и он не среди
// выводимых легендарок или получаемых мутов за кампанию, то можно советовать
// забирать за серебро". jackpot_hall/event_hall/mystery_hall - залы обмена,
// выводящие легендарных мутантов отдельным (лучшим) путём; campaign - квестовая
// кампания. Если у мутанта есть хоть один такой путь - тир-вердикт остаётся
// как есть (ждать лучший путь), иначе дешёвая серебряная цена сама по себе
// повод взять, даже если тир слабый/неизвестный. Подтверждено живым кейсом
// (specimen_ee_06 "Королева Раккти" - только gold_shop/box/bundle/breeding/
// roulette, живой тест 2026-12-08 ошибочно дал "неиграбелен, не берём" на
// серебряный оффер).
const SILVER_EXEMPT_TYPES = new Set(['jackpot_hall', 'event_hall', 'mystery_hall', 'campaign'])

function hasBetterObtainRoute(id: string): boolean {
  const types = obtainTypesById.get(id)
  if (!types) return false
  for (const t of SILVER_EXEMPT_TYPES) if (types.has(t)) return true
  return false
}

// specimenId - lowercase id мутанта. Возвращает null, только если id не дан
// (например, награда ещё не резолвится) - сам факт отсутствия тира на сайте
// это ВАЛИДНЫЙ вердикт ("неиграбелен"), не повод пропустить оценку.
// priceType - валюта ТЕКУЩЕГО оффера (если это прямая покупка мутанта) - см.
// SILVER_EXEMPT_TYPES выше; не задан для PvP-наград/пак-мутантов, где нет
// отдельной цены за конкретного мутанта.
function mutantVerdict(
  specimenId: string | null | undefined,
  priceType?: 'hardcurrency' | 'softcurrency' | 'usd' | null,
): string | null {
  if (!specimenId) return null
  const id = specimenId.toLowerCase()
  const m = mutantsById.get(id)
  const bucket = tierBucket(m?.tier)
  let text =
    bucket === '4none' && priceType === 'softcurrency' && !hasBetterObtainRoute(id)
      ? 'тир слабый, но цена в серебре - можно забрать'
      : tierVerdictText(bucket)
  if (goldCoverage.has(id)) text += ', кроет плав/кузню'
  return text
}

// shopOfferSpecimenId/selectTodayShopItems - общий модуль с
// render-today-shop.astro, см. комментарий в today-shop-items.ts.

// Топ-тир (CTID-награда конца сезона) - specimen-награда с максимальным tier.
function pvpTopRewardSpecimenId(tiers: AnnouncementItemLike['pvpRewardTiers']): string | null {
  if (!tiers || tiers.length === 0) return null
  const top = tiers.reduce((best, t) => (t.tier > best.tier ? t : best))
  const specimen = top.items.find((it) => /^specimen_/i.test(it.id))
  return specimen ? specimen.id.toLowerCase() : null
}

// specimenId БЕЗ суффикса варианта - для вердикта. boxIds - "скам"-оговорка
// для сундуков/паков, которые приезжают в todayShop из того же дневного пула,
// что и специмены (см. комментарий у boxIds в loadVerdictData).
// Возвращает канонический (lowercase, как в boxIds/boxes.json) itemId бокса,
// если rawId - оффер бокса/пака из boxes.json, иначе null. findBox на
// странице рендера принимает lowercase как есть (есть lowercase-фолбэк), так
// что сам регистр не важен.
function boxOfferItemId(rawId: string): string | null {
  const afterSprint = rawId.includes('|') ? rawId.slice(rawId.indexOf('|') + 1) : rawId
  const withoutShopPrefix = afterSprint.replace(/^shop_/i, '')
  if (boxIds.has(afterSprint.toLowerCase())) return afterSprint.toLowerCase()
  if (boxIds.has(withoutShopPrefix.toLowerCase())) return withoutShopPrefix.toLowerCase()
  return null
}

function isBoxOffer(rawId: string): boolean {
  return boxOfferItemId(rawId) !== null
}

// Юзер 2026-12-09: "нет рендеров боксов" - для боксов/паков внутри
// "Сегодня в магазине" раньше была только текстовая строка в подписи, без
// собственной картинки (в отличие от пак-мутантов, см. packMutantCardJobs
// ниже). Дедуп по itemId на весь todayShop-пост - тот же бокс в двух офферах
// (бронза/серебро/золото/платина одного контейнера) в один день не редкость,
// карточка контента у него одна и та же.
function collectBoxOfferItemIds(todayShop: AnnouncementLike): string[] {
  const seen = new Set<string>()
  for (const x of todayShop.items) {
    const itemId = boxOfferItemId(x.id)
    if (itemId) seen.add(itemId)
  }
  return [...seen]
}

// Не-мутантские награды пака/адвент-бокса (packRewards) - на сайте по клику
// открывается лист состава (AnnouncementCard.astro, getRewardLabel из
// bingo-textures.ts), но тот резолвер тянет craft-simulator.ts -> raw-text
// импорт .txt через Vite-плагин, который голый tsx не понимает (см. комментарий
// про границу tsx/Vite в today-shop-items.ts). Вместо полного резолвера -
// прямой лукап по тем же JSON (orbs.json/material.json), которых обычно
// достаточно для содержимого паков; необычный id просто человекочитаемо
// причёсываем, а не падаем.
const orbNameById = new Map((orbsRaw as { id: string; name: string }[]).map((o) => [o.id, o.name]))
const materialNameById = new Map(
  (materialsRaw as { id: string; name: string }[]).map((m) => [m.id, m.name]),
)
const CURRENCY_WORD: Record<string, string> = { hardcurrency: 'золота', softcurrency: 'серебра' }

function rewardLabel(reward: { name: string; type: string; amount: number }): string {
  const currencyWord = CURRENCY_WORD[reward.type]
  if (currencyWord) return `${reward.amount.toLocaleString('ru-RU')} ${currencyWord}`
  const known = orbNameById.get(reward.name) ?? materialNameById.get(reward.name)
  const label =
    known ??
    reward.name
      .replace(/^(Material_|orb_)/i, '')
      .replace(/_/g, ' ')
      .trim()
  return `${reward.amount}× ${label}`
}

// Уровень/звезда для Satori-карточки пак-мутанта - то же, что стат-бот
// показывает по умолчанию, когда игрок просит мутанта без модификаторов
// (DEFAULT_LEVEL в bot-parser.ts, старшая доступная звезда).
const CARD_LEVEL = 30
const CARD_ATK_MULTIPLIERS = { 1: 1, 2: 1 }

// specimenId - lowercase id. null, если мутанта нет в mutants.json вообще
// (награда ещё не резолвится на сайте) - рендерить нечего.
async function renderPackMutantCard(specimenId: string): Promise<Buffer | null> {
  const raw = mutantsRawById.get(specimenId)
  if (!raw) return null
  const normalized = normalizeMutant(raw)
  const starIndex = normalized.availableStars.size > 0 ? Math.max(...normalized.availableStars) : 0
  // Сферовка №1 с сайта, если она есть у мутанта - "со сферовками", как
  // просил Женя 2026-12-06, а не голые слоты (дефолт стат-бота без модификатора
  // ничего не подставляет сам, см. bot-parser.ts - сборку нужно запросить явно).
  const builds = orbBuildsFor(String(raw.id ?? specimenId))
  let basicOrbIds: (string | null)[] | undefined
  let specialOrbId: string | null = null
  if (builds.length > 0) {
    const fromBuild = orbIdsFromBuild(builds[0], normalized.basicSlotCount)
    basicOrbIds = fromBuild.basicOrbIds
    specialOrbId = fromBuild.specialOrbId
  }
  const panel = buildPanelData(raw, {
    level: CARD_LEVEL,
    starIndex,
    basicOrbIds,
    specialOrbId,
    orbBuildIndex: builds.length > 0 ? 0 : null,
    atkMultipliers: CARD_ATK_MULTIPLIERS,
  })
  return renderStatsCard({
    panel,
    level: CARD_LEVEL,
    starIndex,
    atkMultipliers: CARD_ATK_MULTIPLIERS,
  })
}

// Женя 2026-12-06: мут внутри пака с тиром 3 и выше (т.е. тир вообще есть -
// '4none' значит тира нет или он худший, см. tierBucket) - отдельное фото со
// статами и сферовкой, как даёт стат-бот, не громоздкая модалка сайта.
// Дедуп по специмену на весь todayShop-пост: один и тот же мут в двух паках в
// один день - редкость, но карточку всё равно шлём один раз. Без рендера -
// чтобы --dry-run мог показать, кого бы отрендерил, не дёргая CDN/Satori.
function packMutantId(entry: PackMutantEntry): string {
  return typeof entry === 'string' ? entry : entry.id
}

function collectPackMutantSpecimens(todayShop: AnnouncementLike): string[] {
  const seen = new Set<string>()
  for (const x of todayShop.items) {
    for (const rawSid of x.packMutants ?? []) {
      const sid = packMutantId(rawSid).toLowerCase()
      if (seen.has(sid)) continue
      if (tierBucket(mutantsById.get(sid)?.tier) === '4none') continue
      seen.add(sid)
    }
  }
  return [...seen]
}

async function packMutantCardJobs(
  todayShop: AnnouncementLike,
  specimenIds: string[],
): Promise<ImageJob[]> {
  const jobs: ImageJob[] = []
  for (const sid of specimenIds) {
    try {
      const buffer = await renderPackMutantCard(sid)
      if (buffer) jobs.push({ announcement: todayShop, buffer })
    } catch (err) {
      console.error(`[digest] карточка пак-мутанта ${sid} не отрендерилась:`, err)
    }
  }
  return jobs
}

// HTML parse_mode (см. sendMessage/sendAlbum) - только &/</> значат что-то
// особое, экранируем их в КАЖДОМ динамическом куске (настоящее игровое имя)
// перед вставкой в шаблон. Статичные части шаблона (иконки, "тир", "—", сами
// теги <b>) пишем как есть - это наша собственная разметка, не данные.
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Юзер 2026-12-09: "поиграть с MD-редактированием, чтобы подпись читалась
// приятнее и целостнее" - раньше подпись шла БЕЗ parse_mode вообще (см.
// комментарий у sendAlbum ниже про 400-ку 2026-11-23 от "_"/"*"/"[" в
// реальных игровых именах). Markdown/MarkdownV2 держат ~10+ спецсимволов,
// которые пришлось бы экранировать в каждом имени - тот же класс бага легко
// вернуть по невнимательности. HTML safer: по факту ломают разметку только
// &/</>, их и экранируем (escapeHtml) в каждом месте, где в шаблон попадает
// НЕ наша строка, а игровое имя/заголовок - жирный заголовок категории
// добавляем тут же, вокруг избегаем вложенных тегов.
function boldHeader(icon: string, title: string): string {
  return `${icon} <b>${escapeHtml(title)}</b>`
}

// Основная строка подписи для ОДНОЙ записи дайджеста (область сузена до
// todayShop/pvp/evoDiscount/madnessDiscount, юзер 2026-11-25):
// todayShop - по 1 офферу в строку (Женя: "чуть другой формат... по 1
// предложению в строку"), специмены с тир-вердиктом, сундуки/паки с
// "покупать не советуем", остальное без вердикта; pvp-награда - тир-вердикт;
// эво-скидка - "скип", если меньше 80%; маднесс - без вердикта, просто факт.
function captionLineFor(a: AnnouncementLike): string {
  const icon = CATEGORY_ICON[a.category] ?? '🔔'
  const it = a.items[0]
  if (a.category === 'pvp') {
    const verdict = mutantVerdict(pvpTopRewardSpecimenId(it?.pvpRewardTiers))
    return `${boldHeader(icon, a.title)}${verdict ? ` — награда: ${escapeHtml(verdict)}` : ''}`
  }
  if (a.category === 'exchange') {
    const covering = a.items
      .map((x) => x.specimenId)
      .filter((sid): sid is string => !!sid && goldCoverage.has(sid.toLowerCase()))
    const names = a.items
      .filter((x) => x.specimenId && covering.includes(x.specimenId))
      .map((x) => escapeHtml(x.name ?? x.id))
    return `${boldHeader(icon, a.title)}${names.length > 0 ? ` — кроет плав/кузню: ${names.join(', ')}` : ''}`
  }
  if (a.category === 'todayShop') {
    const parts = a.items.map((x) => {
      const xName = escapeHtml(x.name ?? x.id)
      const specimenId = shopOfferSpecimenId(x.id)
      if (specimenId) {
        // Тир пишем явно числом, не только вердиктом - юзер 2026-12-07:
        // "в подписи у ламы не написан тир" (вердикт был, тира самого не было).
        const tier = mutantsById.get(specimenId)?.tier
        const bits = [tier ? `тир ${tier}` : null, mutantVerdict(specimenId, x.price?.type)]
          .filter((b): b is string => !!b)
          .map(escapeHtml)
        return bits.length > 0 ? `• ${xName} (${bits.join(', ')})` : `• ${xName}`
      }
      // Пак с фиксированным содержимым (shopitems.xml ArticleItem) и/или
      // адвент-бокс с ресурсной наградой - в самом id нет specimen_*. Женя
      // 2026-12-06/07: упоминать мутантов внутри пака (с тиром, если есть) и,
      // раз на сайте по клику уже открывается состав, писать текстом и
      // ресурсные награды (packRewards) - у адвент-бокса мутантов нет вообще,
      // только награда. Юзер 2026-12-09: перечислять только тир 3 и выше (как
      // уже фильтрует collectPackMutantSpecimens для самих карточек ниже) -
      // иначе список на крупный контейнер (видели живьём 38 имён на "Усиленный
      // контейнер «Ранение»") нечитаем и бесполезен (слабые мутанты всё равно
      // "не берём"); и ставить тот же вердикт, что и прямым офферам.
      const mutantParts = (x.packMutants ?? [])
        .filter((e) => tierBucket(mutantsById.get(packMutantId(e).toLowerCase())?.tier) !== '4none')
        .map((e) => {
          const id = packMutantId(e).toLowerCase()
          const m = mutantsById.get(id)
          const label = escapeHtml(m?.name ?? packMutantId(e))
          const bits = [m?.tier ? `тир ${m.tier}` : null, mutantVerdict(id)]
            .filter((b): b is string => !!b)
            .map(escapeHtml)
          return bits.length > 0 ? `${label} (${bits.join(', ')})` : label
        })
      const contentParts = [
        ...mutantParts,
        ...(x.packRewards ?? []).map(rewardLabel).map(escapeHtml),
      ]
      if (contentParts.length > 0) return `• ${xName} (${contentParts.join(', ')})`
      if (isBoxOffer(x.id)) return `• ${xName} (покупать не советуем)`
      return `• ${xName}`
    })
    return `${boldHeader(icon, a.title)}:\n${parts.join('\n')}`
  }
  if (a.category === 'box') {
    return `${boldHeader(icon, a.title)} — покупать не советуем`
  }
  if (a.category === 'evoDiscount') {
    const goldPct = /золото (\d+)%/.exec(a.title)?.[1]
    const silverPct = /серебро (\d+)%/.exec(a.title)?.[1]
    const min = Math.min(
      goldPct ? Number(goldPct) : Infinity,
      silverPct ? Number(silverPct) : Infinity,
    )
    return `${boldHeader(icon, a.title)}${Number.isFinite(min) && min < 80 ? ' — скип, ждём повыгоднее' : ''}`
  }
  return boldHeader(icon, a.title)
}

// url - обычный живой скрин (screenshot-today-shop/screenshot-announcement,
// Chromium на отдельном Vercel-запросе); buffer - готовый PNG, отрендеренный
// тут же в процессе (Satori-карточка мутанта из пака, см. packMutantCardJobs) -
// для него сети вообще не нужно, только отправка в альбом.
interface ImageJob {
  announcement: AnnouncementLike
  url?: string
  buffer?: Buffer
}

// todayShop - синтетическая запись (см. main()), страница сама вычисляет
// "сегодня" и сама фильтрует shopForecast/dailyNews, id/date ей не нужны.
// pvp/evoDiscount/madnessDiscount - обычный живой рендер карточки анонса
// (тот же AnnouncementCard.astro, что на /announcements).
async function resolveImageUrl(a: AnnouncementLike): Promise<string> {
  if (a.category === 'todayShop') {
    return `${SITE_ORIGIN}/api/screenshot-today-shop`
  }
  return `${SITE_ORIGIN}/api/screenshot-announcement?id=${encodeURIComponent(a.id)}`
}

function getCreds(): { botToken: string; channelId: string } | null {
  const botToken = process.env.TELEGRAM_BOT_TOKEN
  const channelId = process.env.TELEGRAM_CHANNEL_ID
  if (!botToken || !channelId) {
    console.log('[digest] TELEGRAM_BOT_TOKEN/TELEGRAM_CHANNEL_ID не заданы - best-effort пропуск')
    return null
  }
  return { botToken, channelId }
}

async function sendMessage(
  botToken: string,
  channelId: string,
  text: string,
  html = true,
): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: channelId,
      text,
      ...(html ? { parse_mode: 'HTML' } : {}),
    }),
  })
  if (!res.ok) throw new Error(`sendMessage ${res.status}: ${await res.text()}`)
}

// Фото скачиваем сами и шлём байтами (attach://), не ссылкой - Telegram
// должен не только резолвить наш домен, но и дождаться live-рендера
// Chromium на холодном Vercel-контейнере (до ~15 c), ссылкой это ненадёжно.
async function sendAlbum(
  botToken: string,
  channelId: string,
  jobs: ImageJob[],
  caption: string | null,
): Promise<{ sent: ImageJob[]; failed: ImageJob[] }> {
  const sent: ImageJob[] = []
  const failed: ImageJob[] = []
  const form = new FormData()
  const media: Record<string, unknown>[] = []

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]
    try {
      let buffer: Buffer
      if (job.buffer) {
        buffer = job.buffer
      } else if (job.url) {
        const res = await fetch(job.url, { signal: AbortSignal.timeout(30_000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        buffer = Buffer.from(await res.arrayBuffer())
      } else {
        throw new Error('job has neither url nor buffer')
      }
      const field = `file${i}`
      form.append(field, new Blob([new Uint8Array(buffer)]), `${field}.png`)
      // parse_mode HTML (юзер 2026-12-09, "поиграть с MD-редактированием"):
      // подпись несёт настоящие игровые имена - те несут "_"/"*"/"[" (реальные
      // примеры, см. тот же класс бага в telegram-admin-bot.ts), под которыми
      // Markdown падает 400-кой. HTML ломают только &/</>, которые captionLineFor
      // экранирует в каждом динамическом куске (escapeHtml) - сама же разметка
      // (<b>/<a>) добавляется ТОЛЬКО нами, не из игровых данных.
      const entry: Record<string, unknown> = { type: 'photo', media: `attach://${field}` }
      if (i === 0 && caption) {
        entry.caption = caption
        entry.parse_mode = 'HTML'
      }
      media.push(entry)
      sent.push(job)
    } catch (err) {
      console.error(`[digest] скриншот ${job.announcement.id} не удался:`, err)
      failed.push(job)
    }
  }

  if (media.length === 0) return { sent, failed }
  form.append('chat_id', channelId)
  form.append('media', JSON.stringify(media))

  // НАЙДЕНО 2026-12-07: этот fetch был без try/catch - сетевой сбой (голый
  // "fetch failed", без HTTP-статуса) падал необработанным исключением через
  // main() и ронял весь скрипт (exit 1) раньше, чем успевал записаться итоговый
  // лог или текстовый фолбэк; пост в тот день ушёл только со второго часового
  // прогона. Раз уже собрали карточки в память - сетевой сбой именно здесь не
  // повод терять весь альбом молча, тем более других альбомов/прогонов может
  // не быть: считаем chunk целиком неудавшимся, чтобы main() включил текстовый
  // фолбэк, как для любой другой неудачной карточки.
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMediaGroup`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000),
    })
    if (!res.ok) throw new Error(`sendMediaGroup ${res.status}: ${await res.text()}`)
  } catch (err) {
    console.error('[digest] sendMediaGroup не удался:', err)
    return { sent: [], failed: [...failed, ...sent] }
  }
  return { sent, failed }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  // --force-send - ручной тест живой отправки вне окна 15:00 МСК (см. --dry-run
  // чуть выше): маркер и альбом ведут себя как в бою, просто не ждём часа.
  const forceSend = process.argv.includes('--force-send')
  const now = new Date()
  const todayKey = mskDateKey(now)

  const marker = await readJson<{ date: string } | null>(MARKER_PATH, null)
  if (marker?.date === todayKey) {
    console.log(`[digest] за ${todayKey} уже отправлено - пропуск`)
    return
  }
  if (!dryRun && !forceSend && mskHour(now) < SEND_AT_MSK_HOUR) {
    console.log(
      `[digest] МСК-час ${mskHour(now)} < ${SEND_AT_MSK_HOUR} - рано, ждём прогона под конец окна`,
    )
    return
  }

  const announcements = await readJson<AnnouncementLike[]>('src/data/announcements.json', [])
  // Область дайджеста - pvp/evoDiscount/madnessDiscount/box из обычных
  // announcements.json-категорий (юзер 2026-11-25, после фидбека Жени - см.
  // докстринг файла; box возвращён 2026-12-06). shopForecast/dailyNews тоже не
  // отсюда - их несёт отдельная синтетическая категория 'todayShop'
  // (todayShopItems ниже): срез уже известных офферов из ЛЮБОЙ (не обязательно
  // сегодняшней) записи этих категорий, чей exactDateStart приходится именно
  // на сегодня.
  const DIGEST_CATEGORIES = new Set(['exchange', 'pvp', 'evoDiscount', 'madnessDiscount', 'box'])
  const todays = announcements.filter(
    (a) => DIGEST_CATEGORIES.has(a.category) && mskDateKey(new Date(a.date)) === todayKey,
  )

  // selectTodayShopItems сканирует ВСЕ записи категории, не только последнюю
  // (найдено 2026-11-25: подтверждённый kartel-датой оффер из прошлого
  // спринта "потерялся", когда детектор перекатился на новый - см.
  // комментарий в today-shop-items.ts) и дедупит shopForecast/dailyNews между
  // собой без схлопывания настоящих разных вариантов (Gold/rc/Bronze).
  const todayShopItems = selectTodayShopItems(announcements, todayKey)
  if (todayShopItems.length > 0) {
    todays.push({
      id: `todayShop-${todayKey}`,
      date: now.toISOString(),
      category: 'todayShop',
      title: 'Сегодня в магазине',
      items: todayShopItems,
    })
  }

  // Сортировка ПОСЛЕ push todayShop (найдено 2026-11-25: раньше сортировали
  // ДО push - запись всегда попадала в конец массива независимо от
  // CATEGORY_ORDER, из-за чего "todayShop первым" с прошлого коммита так и
  // не сработало на практике).
  todays.sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a.category)
    const ib = CATEGORY_ORDER.indexOf(b.category)
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib)
  })

  if (todays.length === 0) {
    console.log(`[digest] за ${todayKey} новых записей нет - пост не нужен`)
    if (!dryRun) {
      await fs.writeFile(MARKER_PATH, JSON.stringify({ date: todayKey }) + '\n', 'utf-8')
    }
    return
  }

  await loadVerdictData()
  const contentLines = todays.map(captionLineFor)
  const hashtags = [...new Set(todays.map((a) => CATEGORY_HASHTAG[a.category]).filter(Boolean))]
  const fullText = [
    `📅 <b>Обновления за ${ruDateLabel(now)}</b>`,
    '',
    ...contentLines,
    '',
    hashtags.join(' '),
    '',
    '<a href="https://archivist-library.com/announcements">Подробнее на сайте</a>',
    'Что берём сегодня?',
  ].join('\n')

  // Telegram кэпит caption sendMediaGroup/sendPhoto в 1024 символа (не 4096,
  // как у обычного sendMessage) - НАЙДЕНО на живом тесте 2026-11-23: с
  // вердиктами на каждую карточку подпись из 14 записей вышла за лимит, и
  // sendMediaGroup упал ЦЕЛИКОМ 400-кой ("caption is too long"). Юзер
  // 2026-11-23 попросил одну подпись, не две сообщения - обычный день
  // (1-3 категории) укладывается в лимит легко, caption = fullText как есть.
  // Усечение - только страховка на редкий очень насыщенный день: тогда
  // целиком текст уходит ДОПОЛНИТЕЛЬНО отдельным сообщением (ничего не
  // теряем молча), а на фото - подпись, обрезанная по границе строки.
  const TELEGRAM_CAPTION_LIMIT = 1024
  const truncated = fullText.length > TELEGRAM_CAPTION_LIMIT
  const caption = truncated
    ? fullText.slice(0, TELEGRAM_CAPTION_LIMIT - 20).replace(/\n[^\n]*$/, '') + '\n…см. ниже'
    : fullText

  const jobs: ImageJob[] = await Promise.all(
    todays.map(async (a) => ({ announcement: a, url: await resolveImageUrl(a) })),
  )

  // Карточки боксов/паков и пак-мутантов - сразу после фото самого todayShop
  // (это его детализация), перед exchange/pvp/..., не отдельной строкой
  // подписи. Порядок: сам грид todayShop -> карточки контента боксов -> карточки
  // пак-мутантов (найдено 2026-12-09: боксы/паки внутри todayShop раньше
  // никогда не получали собственную картинку, только текстовую строку в
  // подписи - используем ТОТ ЖЕ screenshot-announcement, что и для отдельной
  // категории 'box', через синтетический id "box-render-<itemId>", см.
  // render/[id].astro и screenshot-announcement.ts).
  const todayShopAnnouncement = todays.find((a) => a.category === 'todayShop')
  const boxOfferItemIds = todayShopAnnouncement ? collectBoxOfferItemIds(todayShopAnnouncement) : []
  const packSpecimenIds = todayShopAnnouncement
    ? collectPackMutantSpecimens(todayShopAnnouncement)
    : []

  if (dryRun) {
    console.log(
      `[digest] --dry-run: за ${todayKey} отправилось бы ${jobs.length} карточек + ${boxOfferItemIds.length} карточек боксов + ${packSpecimenIds.length} карточек пак-мутантов (до ${Math.ceil((jobs.length + boxOfferItemIds.length + packSpecimenIds.length) / MAX_ALBUM_SIZE)} альбомов):`,
    )
    console.log(caption)
    if (truncated) {
      console.log(
        `--- (подпись обрезана, ${fullText.length} > ${TELEGRAM_CAPTION_LIMIT}, полный текст уйдёт отдельным сообщением) ---`,
      )
      console.log(fullText)
    }
    for (const j of jobs)
      console.log(`  - [${j.announcement.category}] ${j.announcement.title} -> ${j.url}`)
    for (const itemId of boxOfferItemIds)
      console.log(
        `  - [box-offer] ${itemId} -> ${SITE_ORIGIN}/api/screenshot-announcement?id=box-render-${itemId}`,
      )
    for (const sid of packSpecimenIds)
      console.log(`  - [pack-mutant] ${mutantsById.get(sid)?.name ?? sid} -> Satori-карточка`)
    return
  }

  if (todayShopAnnouncement) {
    const todayShopIdx = jobs.findIndex((j) => j.announcement === todayShopAnnouncement)
    const boxJobs: ImageJob[] = boxOfferItemIds.map((itemId) => ({
      announcement: todayShopAnnouncement,
      url: `${SITE_ORIGIN}/api/screenshot-announcement?id=${encodeURIComponent(`box-render-${itemId}`)}`,
    }))
    if (boxJobs.length > 0) jobs.splice(todayShopIdx + 1, 0, ...boxJobs)
    if (packSpecimenIds.length > 0) {
      const packJobs = await packMutantCardJobs(todayShopAnnouncement, packSpecimenIds)
      if (packJobs.length > 0) jobs.splice(todayShopIdx + 1 + boxJobs.length, 0, ...packJobs)
    }
  }

  const creds = getCreds()
  if (!creds) return

  const failedAll: ImageJob[] = []
  for (let i = 0; i < jobs.length; i += MAX_ALBUM_SIZE) {
    const chunk = jobs.slice(i, i + MAX_ALBUM_SIZE)
    const { failed } = await sendAlbum(
      creds.botToken,
      creds.channelId,
      chunk,
      i === 0 ? caption : null,
    )
    failedAll.push(...failed)
  }
  // Подпись - только на первом фото первого альбома. Если альбом был ровно
  // один и он целиком упал - текст ещё не ушёл ни разу, шлём fullText
  // отдельным сообщением, чтобы день не остался совсем без дайджеста. Если
  // подпись пришлось обрезать (редкий насыщенный день) - полный текст уходит
  // ДОПОЛНИТЕЛЬНО, после фото (best-effort, не гейтит delivered). В обычный
  // день (подпись не обрезана) второе сообщение не нужно - юзер 2026-11-23
  // явно попросил одну подпись, не две.
  const totalFailure = jobs.length > 0 && failedAll.length === jobs.length
  let textFallbackOk = false
  if (totalFailure) {
    // fullText уже собран с HTML-тегами (<b>/<a>, см. captionLineFor/boldHeader) -
    // html=true (дефолт) обязателен, иначе Telegram покажет теги буквально.
    textFallbackOk = await sendMessage(creds.botToken, creds.channelId, fullText)
      .then(() => true)
      .catch((err) => {
        console.error('[digest] текстовый фолбэк тоже не ушёл:', err)
        return false
      })
  } else if (truncated) {
    await sendMessage(creds.botToken, creds.channelId, fullText).catch((err) =>
      console.error('[digest] полный текст (после обрезанной подписи) не ушёл (best-effort):', err),
    )
  }
  if (failedAll.length > 0 && !totalFailure) {
    // escapeHtml(title): настоящее игровое имя - раньше здесь отправляли
    // html=false (plain) именно чтобы не ломаться на нём под Markdown; теперь,
    // раз остальной дайджест уже на HTML, держим один parse_mode везде, просто
    // экранируем сам текст заголовка.
    const lines = failedAll.map(
      (j) => `⚠️ ${escapeHtml(j.announcement.title)} - скриншот не удался`,
    )
    await sendMessage(creds.botToken, creds.channelId, lines.join('\n')).catch((err) =>
      console.error('[digest] алерт про упавшие скриншоты не ушёл:', err),
    )
  }

  // Маркер пишем, только если реально хоть что-то ушло (картинка или текстовый
  // фолбэк) - иначе полный провал (например, скриншот-эндпоинт недоступен
  // весь день) тихо съедает сегодняшний дайджест насовсем, без шанса на повтор
  // следующим часовым прогоном (НАЙДЕНО на живом тесте 2026-11-22: сетевой
  // таймаут до всех 5 скриншотов разом всё равно писал маркер "отправлено").
  const delivered = jobs.length - failedAll.length > 0 || textFallbackOk
  if (delivered) {
    await fs.writeFile(MARKER_PATH, JSON.stringify({ date: todayKey }) + '\n', 'utf-8')
  } else {
    console.error(
      `[digest] за ${todayKey} НИЧЕГО не ушло - маркер не пишем, следующий прогон повторит`,
    )
  }
  console.log(
    `[digest] за ${todayKey} отправлено ${jobs.length - failedAll.length}/${jobs.length} карточек`,
  )
}

runMain(import.meta.url, 'digest', main)
