// Единый резолвер точных дат (этап 4 аудита Opus 5.5). В БОЕВОМ режиме с
// 2026-12-12 - используется напрямую в exactDateFor (build-announcements.ts)
// и в detectShopForecast/detectDailyNews вместо старого pickFilterDateRange.
//
// Раньше каждый потребитель брал у kartel-снимка ОДНО окно фильтра - то, что
// fetch-filters.py::pick_current выбрал "ближе всего к сейчас", - и отбраковывал
// его своим окном: прогноз (shopForecast/dailyNews) - спринт +-3 дня, рейды/
// боксы/залы (exactDateFor) - "не старше 30 дней и не кончилось >3 дней назад".
// Игра переиспользует имена фильтров, и у одного имени бывает несколько окон
// (kartel отдаёт их все). pick_current выбирает, не зная, какое окно нужно
// потребителю: подходящее окно (например, будущее, внутри нужного спринта)
// терялось, неподходящее отбраковывалось - отсюда класс "чужая дата" (три
// волны регрессий, LuckyBox_Research_IX и т.п.).
//
// resolveFilterDate() - тот же принцип выбора, что pick_current (активное сейчас,
// иначе ближайшее по старту к сейчас), но ТОЛЬКО среди окон, подходящих под
// ожидание потребителя. Все окна переиспользуемых имён берутся из
// `occurrences` снимка (fetch-filters.py).
//
// До переключения резолвер отработал в теневом режиме (shadowCompare,
// удалён вместе с переключением - история в git) - 0 расхождений из 466
// сравнений на последнем прогоне перед включением.
import type { FilterDateRange, LiveSnapshot } from './kartel-filter-dates'

const DAY_MS = 86_400_000
const STALE_PAST_DAYS = 30
const ENDED_GRACE_DAYS = 3

export type DateExpectation =
  // Прогноз спринта: старт окна внутри [startMs, endMs).
  | { kind: 'sprint'; startMs: number; endMs: number }
  // Свежий объект (рейд/бокс/зал): старт не старше 30 дней, и окно не
  // закончилось больше 3 дней назад - те же пороги, что exactDateFor().
  | { kind: 'fresh'; nowMs: number }

function fits(r: FilterDateRange, exp: DateExpectation): boolean {
  const start = Date.parse(r.start)
  if (Number.isNaN(start)) return false
  if (exp.kind === 'sprint') return start >= exp.startMs && start < exp.endMs
  if (start < exp.nowMs - STALE_PAST_DAYS * DAY_MS) return false
  if (r.end) {
    const end = Date.parse(r.end)
    if (!Number.isNaN(end) && end < exp.nowMs - ENDED_GRACE_DAYS * DAY_MS) return false
  }
  return true
}

export function resolveFilterDate(
  snapshot: Pick<LiveSnapshot, 'filters' | 'occurrences'>,
  name: string | null | undefined,
  exp: DateExpectation,
  nowMs: number = Date.now(),
): FilterDateRange | null {
  if (!name) return null
  const all = snapshot.occurrences[name] ?? (snapshot.filters[name] ? [snapshot.filters[name]] : [])
  const valid = all.filter((r) => fits(r, exp))
  if (valid.length === 0) return null
  // Тот же приоритет, что pick_current в fetch-filters.py - но только среди
  // окон, подходящих потребителю.
  const score = (r: FilterDateRange): [number, number] => {
    const start = Date.parse(r.start)
    const end = r.end ? Date.parse(r.end) : NaN
    if (!Number.isNaN(end) && start <= nowMs && nowMs < end) return [0, 0]
    return [1, Math.abs(nowMs - start)]
  }
  return valid.reduce((best, r) => {
    const [a1, a2] = score(r)
    const [b1, b2] = score(best)
    return a1 < b1 || (a1 === b1 && a2 < b2) ? r : best
  })
}
