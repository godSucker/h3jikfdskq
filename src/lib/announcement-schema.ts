// Единственный источник правды для формы данных анонса (announcements.json) -
// используется И build-announcements.ts (голый `npx tsx`, публикация), И
// announcements-render.ts (Vite/Astro, рендер). Файл намеренно БЕЗ импортов -
// тот же принцип, что announcement-categories.ts: build-announcements.ts не
// может импортировать announcements-render.ts (тот тянет localisation/
// craft-simulator с Vite-only `?raw`-импортами .txt, падает на голом tsx с
// ERR_UNKNOWN_FILE_EXTENSION).
//
// НАЙДЕНО (Opus 5.5 audit, 2026-09-22): AnnouncementItem/Announcement были
// объявлены дважды и разъехались - версия в announcements-render.ts не несла
// exactDateEnd/exactDateApprox/exactDateOpenEnd/sprintKey, ribbon был
// типизирован как голый string. CATEGORY_ICON (build-announcements.ts) не
// содержал 'eventLadder' - живой баг: анонс с этой категорией уходил в личный
// Telegram-алерт (notifyRunSummary) с эмодзи-заглушкой 🔔 вместо своего.
// RIBBONS дублировался в announcements-render.ts отдельной константой.

// Зеркалит OfferRibbon из scripts/shop-offer-tags.ts - держим отдельным
// маленьким типом, а не импортом, тот файл вне Vite-графа этой страницы (см.
// комментарий выше про границу tsx/Vite).
export type OfferRibbon =
  'legendary' | 'limited' | 'new' | 'heroic' | 'exclusive' | 'seasonal' | `discount-${number}`

// Именованные ленты (без discount-N - та рисуется по regex в ribbonLabel()).
// Для каждой должен существовать CSS-класс .ribbon-<name> в
// AnnouncementCard.astro и ключ announcements.ribbon.<name> в src/i18n/*.json -
// см. announcement-schema.test.ts.
export const RIBBONS = ['legendary', 'limited', 'new', 'heroic', 'exclusive', 'seasonal'] as const

// Категории детекторов. Для каждой должен существовать ключ
// announcements.category.<name> в src/i18n/*.json и запись в CATEGORY_ICON
// ниже - см. announcement-schema.test.ts.
export const CATEGORIES = [
  'mutant',
  'skin',
  'bingo',
  'box',
  'exchange',
  'raid',
  'ladder',
  'eventLadder',
  'reactor',
  'token',
  'shopForecast',
  'dailyNews',
  'eventQuests',
  'pvp',
  'evoDiscount',
  'madnessDiscount',
  'rebalance',
] as const

// Эмодзи для личного Telegram-алерта (notifyRunSummary в build-announcements.ts).
export const CATEGORY_ICON: Record<(typeof CATEGORIES)[number], string> = {
  mutant: '🧬',
  skin: '🎨',
  bingo: '🎲',
  box: '📦',
  exchange: '🔁',
  raid: '⚔️',
  ladder: '🪜',
  eventLadder: '🪜',
  token: '🪙',
  reactor: '🎰',
  shopForecast: '🛒',
  dailyNews: '📰',
  eventQuests: '📜',
  pvp: '🥊',
  evoDiscount: '🧪',
  madnessDiscount: '🎡',
  rebalance: '⚖️',
}

export type DateSource = 'kartel' | 'manual' | 'rule' | 'ladder' | 'inherit' | 'neighbor'

// Мутант внутри пакета (<ArticleItems> в shopitems.xml). star/skin - из
// соседних Tag'ов ArticleItem (stars/skin), ПРИ ИХ НАЛИЧИИ - отсутствие
// значит "обычный мутант без тира/скина" (resolvePackMutants трактует
// отсутствующий star как 'normal'), не "неизвестно". Старая форма (голый
// string id) - записи ДО 2026-12-10, см. комментарий у packMutants ниже.
export type PackMutantEntry =
  string | { id: string; star?: 'bronze' | 'silver' | 'gold' | 'platinum'; skin?: string }

export interface AnnouncementItem {
  id: string
  name: string
  image?: string | null
  addedNames?: string[]
  // Параллельно addedNames (те же индексы) - specimenId каждого добавленного
  // мутанта в lowercase. Нужно дайджесту (scripts/build-daily-digest.ts) для
  // тир-вердикта/проверки "кроет плав-кузню" без повторного парсинга имени.
  // Только bingo - остальные категории несут specimenId в item.id напрямую.
  addedSpecimenIds?: string[]
  // Только eventQuests: этапы, добавленные в уже анонсированную цепочку.
  addedStepIds?: string[]
  // Только rebalance: сколько мутантов затронуто (id записи - дата ребаланса).
  rebalanceCount?: number
  // Только для shopForecast/dailyNews - реальная цена оффера, если она есть
  // (не у всех, часть daily_news - чисто событийные анонсы без покупки).
  // 'usd' - донат-паки за реальные деньги (<RealPrices Currency="USD">).
  price?: { amount: number; type: 'hardcurrency' | 'softcurrency' | 'usd' } | null
  // Только для shopForecast/dailyNews - настоящая игровая лента оффера
  // (offerTag из shopitems.xml), см. scripts/shop-offer-tags.ts.
  ribbon?: OfferRibbon | null
  // Только dailyNews - живой процент скидки (ABGetExperiments, см.
  // scripts/kartel-promo-percents.ts). Пока только баннер тех-центра. null -
  // живых данных нет или сейчас нет акции.
  discountPercent?: number | null
  // shopForecast/dailyNews/raid/ladder/box - точный диапазон ЭТОГО оффера из
  // живого kartel-запроса (см. scripts/kartel-filter-dates.ts). null, если
  // live-данных для него нет.
  exactDateLabel?: string | null
  // ISO-дата начала (не форматированная) - для хронологической сортировки.
  exactDateStart?: string | null
  // ISO-конец окна и пометки вида подписи. approx - "≈ 5 сентября" (оффер
  // датирован по соседям, а не живым окном), openEnd - "26 августа — ?"
  // (начало известно, конец kartel ещё не отдал).
  exactDateEnd?: string | null
  exactDateApprox?: boolean
  exactDateOpenEnd?: boolean
  // Только вместе с exactDateApprox: оценка даты грубая, реальный старт лежит в
  // пределах +-N суток от exactDateStart (баннеры "Скоро в игре" без привязки
  // к предмету датируются по соседям, на истории точно попадает ~53%, в
  // пределах суток ~87%). Карточка показывает "≈ 15 - 17 октября", а не одну
  // дату. Нет поля или 0 - показываем одну дату "≈ 16 октября".
  exactDateUncertainDays?: number
  // Откуда взята дата (служебное поле для журнала точности, на странице не
  // показывается): kartel - живое окно сервера; manual - scripts/manual-filter-
  // dates.json; rule - структурное правило (weekend, 24h-баннер); ladder -
  // лестница дневных офферов; inherit - наследование от якоря или от дня
  // предмета магазина; neighbor - интерполяция по соседям в dailypopup.
  exactDateSource?: DateSource
  // Только shopForecast - 'week'/'month' (окно продажи ~7 или ~28-31 день,
  // см. classifyFeaturedMutant). 'day' - оффер из пула daily-offer.
  featuredMutant?: 'day' | 'week' | 'month' | 'zodiac' | null
  // Мутанты внутри пакета - чтобы тайл прогноза был кликабельным, даже когда
  // сам itemId мутанта не содержит. Старая форма (голый string[] id) - записи
  // детектора ДО 2026-12-10, новая ({id,star?,skin?}) - несёт явный тир/скин
  // пакетного мутанта (см. PackMutantEntry/resolvePackMutants) - модалка
  // иначе сама подставляла лучшую доступную звезду (обычно платину) вместо
  // реальной награды. Старые записи никогда не перезаписываются постфактум
  // (sprint уже не в live-окне) - resolvePackMutants должен понимать обе формы.
  packMutants?: PackMutantEntry[]
  // НЕ-мутантские ресурсы внутри пакета (звёзды/сферы/жетоны/валюта из
  // <ArticleItems>) - найдено 2026-11-25: адвент-боксы (Advent26_Box_NN) несут
  // только такие ArticleItem (Star_Silver, orb_basic_life_01, Material_LP10...),
  // ни одного Specimen_, поэтому раньше не попадали ни в packMutants, ни в
  // target (itemId не резолвится в мутанта/бокс) - тайл был некликабельным,
  // содержимое пакета нигде не показывалось. type/amount - та же форма, что
  // getRewardTexturePath/getRewardLabel (bingo-textures.ts) принимают везде
  // на сайте (box-drop, pvp-награды).
  packRewards?: { name: string; type: 'entity' | 'hardcurrency' | 'softcurrency'; amount: number }[]
  // Только exchange - какой из 3 залов (джекпот/испытания/анализатор тайны).
  hall?: 'jackpot' | 'event' | 'mystery' | null
  // Только hall==='mystery' - цена контракта.
  cost?: { id?: string; amount: number; name: string; image: string | null } | null
  // Только hall==='mystery' - клик должен открыть модалку сразу на этом скине.
  star?: string | null
  skin?: string | null
  // Только pvp - номер сезона/турнира (CTID из kartel getPvPInfo).
  pvpSeason?: number
  // Только pvp - награды по тирам ранга за конец сезона (TR из getPvPInfo).
  // amount/id - сырые игровые id (Specimen_*/Material_*/hardcurrency/
  // softcurrency), разрешаются в иконку+имя при рендере (как у box-drop).
  pvpRewardTiers?: { tier: number; items: { amount: number; id: string }[] }[]
  // raid/ladder - specimenId мутанта-награды (lowercase), reactor - specimenId
  // completion_reward из gacha.json (самая редкая "главная" награда генератора).
  // Нужно дайджесту для тир-вердикта - раньше это поле нигде не сохранялось,
  // только использовалось внутри детектора для картинки и терялось.
  rewardMutantId?: string | null
  // Только exchange - specimenId предмета ряда (lowercase). specimenId уже
  // зашит ВНУТРИ составного item.id (hall|contractId|specimenId[|...]), но
  // парсить его там для каждого потребителя - источник рассинхрона между
  // залами (у jackpot/event и mystery разный состав полей). Явное поле проще
  // и надёжнее.
  specimenId?: string | null
}

// Прогнозы (shopForecast/dailyNews) рисуются двумя неделями спринта, и
// скриншот-бот снимает каждую неделю отдельным кадром. Какой оффер в какой
// неделе - должны считать одинаково И карточка (AnnouncementCard.astro), И бот
// (process-pending-screenshots.ts решает, какие недели вообще снимать), иначе
// бот пришлёт пустой кадр или пропустит неделю. Поэтому логика здесь, один раз.

// Номер спринта прогноза - префикс id первого оффера ("257|...").
export function forecastSprint(items: { id: string }[]): number | null {
  const raw = items[0]?.id.split('|')[0]
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) ? n : null
}

// Один и тот же баннер/иконка может прийти несколькими офферами - на доске
// показываем его один раз (первое вхождение в исходном порядке).
export function dedupeForecastOffers<T extends { image?: string | null }>(items: T[]): T[] {
  return items.filter((o, i, arr) => !o.image || arr.findIndex((x) => x.image === o.image) === i)
}

// Адвент-коробки (Advent26_Box_NN) - обычные shopForecast-офферы, никакой
// отдельной категории/поля для них нет (см. announcement-schema.test.ts -
// CATEGORIES не трогаем). Опознаём по itemId: составной id несёт
// "<sprint>|<itemId>" (см. forecastSprint выше), сам itemId - год (\d{2},
// меняется каждый декабрь) + "_Box_" + номер. Год не фиксируем числом -
// Advent27_ на следующий декабрь матчнется тем же regex без правки кода.
const ADVENT_BOX_RE = /^Advent\d{2}_Box_(\d+)$/

export function isAdventBoxItem(item: { id: string }): boolean {
  const raw = item.id.split('|').pop() ?? item.id
  return ADVENT_BOX_RE.test(raw)
}

// Номер дня календаря (1, 2, 3...) из itemId. Надёжнее exactDateStart для
// сортировки - дни БЕЗ подтверждённого live-окна от kartel до поры до времени
// делят один и тот же приблизительный exactDateStart (конец известного окна
// спринта), так что сортировка по дате даёт кучу "одинаковых" дат подряд, а
// номер дня в itemId известен сразу и всегда однозначен.
export function adventBoxDay(item: { id: string }): number | null {
  const raw = item.id.split('|').pop() ?? item.id
  const m = raw.match(ADVENT_BOX_RE)
  return m ? Number(m[1]) : null
}

// Собирает адвент-коробки для отдельной витрины на /announcements. Смотрим
// ВО ВСЕХ записях shopForecast, не в одной - 25-дневный календарь приходит
// частями по мере публикации live-прогноза (на 2026-12-10 известны только
// дни 01-11), новые дни будут лежать в следующей shopForecast-записи.
// Дедуп по itemId - на случай, если один день засветится в двух соседних
// записях (пересчёт спринта). Сортировка по номеру дня (см. adventBoxDay),
// не по exactDateStart - см. комментарий там.
export function collectAdventBoxes<T extends { id: string }>(
  announcements: { category: string; items: T[] }[],
): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const a of announcements) {
    if (a.category !== 'shopForecast') continue
    for (const it of a.items) {
      if (!isAdventBoxItem(it)) continue
      const key = it.id.split('|').pop() ?? it.id
      if (seen.has(key)) continue
      seen.add(key)
      out.push(it)
    }
  }
  return out.sort((x, y) => (adventBoxDay(x) ?? 999) - (adventBoxDay(y) ?? 999))
}

export const FORECAST_WEEK_MS = 7 * 86_400_000

// Граница недели считается от точного старта спринта, а не от середины списка -
// офферы распределены по дням неравномерно. Оффер без точной даты кладём в
// первую неделю: сортировка карточки и так отправляет такие в конец списка.
export function forecastWeekOf(
  exactDateStart: string | null | undefined,
  sprintStartMs: number,
): 1 | 2 {
  if (!exactDateStart) return 1
  return new Date(exactDateStart).getTime() - sprintStartMs < FORECAST_WEEK_MS ? 1 : 2
}

export interface Announcement {
  id: string
  date: string
  category: string
  title: string
  text?: string | null
  imagePath?: string | null
  sourceUrl?: string | null
  items: AnnouncementItem[]
  link?: string | null
  // Только shopForecast/dailyNews - номер спринта этой записи (см.
  // build-announcements.ts::main() - находит уже опубликованную запись для
  // дозаполнения exactDateLabel на следующих часовых прогонах).
  sprintKey?: string
}
