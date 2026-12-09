import type { BotApi, ChatId } from './telegram-api'
import { planJoin, type GuardConfig, type JoinPlan, type LolsVerdict } from './policy'
import type { SpamCheck } from './spam-db'
import type { GuardStore } from './store'

// Не чаще раза в 5 минут (на экземпляр функции) перепроверяем тех, кому пора, и не
// больше стольких за раз: бот работает по вебхуку, своего таймера у него нет, поэтому
// перепроверка идёт попутно, пока в чате есть движение.
const SWEEP_EVERY_SEC = 300
const SWEEP_BATCH = 10
// Вместе с баном стираем все сообщения человека только если он вошёл не позже суток
// назад: так выглядят свежие бот-аккаунты, а у давнего участника история остаётся
// админам (стирание необратимо, а база может ошибиться).
const REVOKE_WITHIN_SEC = 86400

export interface GuardDeps {
  api: BotApi
  spamDb: (userId: number) => Promise<SpamCheck>
  cfg: GuardConfig
  // Чаты, где бот вообще работает. Пусто/нет = не делает ничего (fail-closed).
  allowedChats: Set<string>
  // Чаты, где рубильник ban действует. null = во всех разрешённых; иначе в
  // остальных разрешённых чатах бот только пишет журнал (боевой чат в логе, тест на
  // отдельной группе).
  enforceChats: Set<string> | null
  // Куда писать журнал решений (чат, группа или личка админа - писать можно нескольким).
  // Без получателей бот молча работает по правилам.
  logChatIds: ChatId[]
  nowSec: () => number
  // Память о недавних входах (перепроверка). Нет = только проверка на входе.
  store?: GuardStore | null
  // Общий на процесс счётчик "когда последний раз перепроверяли".
  sweepGate?: { last: number }
}

export type GuardResult = 'join' | 'command' | 'recheck' | 'ignored'

interface TgUser {
  id: number
  is_bot?: boolean
  first_name?: string
  last_name?: string
  username?: string
}

// Только те поля апдейта, что бот реально читает.
interface TgMember {
  status: string
  is_member?: boolean
  user: TgUser
}
interface TgChat {
  id: number
  title?: string
}
interface TgChatMemberUpdate {
  chat: TgChat
  old_chat_member?: TgMember
  new_chat_member?: TgMember
}
interface TgMessage {
  message_id?: number
  chat: TgChat
  from?: TgUser
  text?: string
  reply_to_message?: { from?: TgUser; text?: string }
}
export interface TgUpdate {
  chat_member?: TgChatMemberUpdate
  message?: TgMessage
}

// Без username: его текст в сообщении Telegram авто-линкует как упоминание, даже без
// parse_mode - бот писал бы невольный пинг человеку из базы спамеров в каждом посте.
const userLabel = (u: TgUser) => {
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || 'без имени'
  return `${name} (id ${u.id})`
}

// Короткая подпись для объявления в чат: только имя, без username и без id; чужой
// текст, поэтому без переводов строк и с ограничением длины.
const publicLabel = (u: TgUser) => {
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  const short = name.length > 40 ? `${name.slice(0, 40)}…` : name
  return short || 'Без имени'
}

const LOLS_RU: Record<LolsVerdict, string> = {
  banned: 'в базе спамеров',
  clean: 'чист',
  unknown: 'нет ответа',
}

// Вход нового участника: был вне чата (вышел/кикнут/заявка не одобрена), стал внутри.
// Наш же бан тоже даёт chat_member-апдейт, но это не вход, а переход member -> kicked,
// поэтому петли нет.
function isJoin(update: TgChatMemberUpdate): boolean {
  const o = update.old_chat_member
  const n = update.new_chat_member
  if (!o || !n) return false
  const wasOut =
    o.status === 'left' ||
    o.status === 'kicked' ||
    (o.status === 'restricted' && o.is_member === false)
  const nowIn = n.status === 'member' || (n.status === 'restricted' && n.is_member === true)
  return wasOut && nowIn
}

async function log(deps: GuardDeps, text: string) {
  console.log(`guard-bot: ${text.replace(/\n/g, ' | ')}`)
  // Каждому получателю отдельно: недоступный (не нажал Start, заблокировал бота) не
  // должен лишать журнала остальных.
  await Promise.all(
    deps.logChatIds.map((id) =>
      deps.api.sendText(id, text).catch((err) => {
        console.error(
          `guard-bot: журнал в ${id} не отправлен:`,
          err instanceof Error ? err.message : err,
        )
      }),
    ),
  )
}

// Любой сбой хранилища не должен ронять бота: перепроверка просто пропускается.
async function safe<T>(fn: () => Promise<T> | undefined, fallback: T): Promise<T> {
  try {
    return (await fn()) ?? fallback
  } catch (err) {
    console.error('guard-bot: хранилище недоступно:', err instanceof Error ? err.message : err)
    return fallback
  }
}

const isEnforced = (deps: GuardDeps, chatId: number | string) =>
  deps.enforceChats === null || deps.enforceChats.has(String(chatId))

// .бан/.разбан живут только в личке бота с админом (logChatIds - туда же бот пишет
// журнал с id людей; публичные объявления в обычных чатах id не содержат, см.
// publicLabel). Приватный чат с ботом может написать только сам этот человек, так что
// отдельная проверка прав не нужна - достаточно того, что сообщение вообще оттуда.
const isTrustedChat = (deps: GuardDeps, chatId: number | string) =>
  deps.logChatIds.some((id) => String(id) === String(chatId))

function agoRu(sec: number): string {
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} мин`
  if (sec < 86400) return `${Math.round(sec / 3600)} ч`
  return `${Math.round(sec / 86400)} сут.`
}

async function onJoin(update: TgChatMemberUpdate, deps: GuardDeps): Promise<void> {
  const chat = update.chat
  const user: TgUser = update.new_chat_member!.user
  const check: SpamCheck = user.is_bot
    ? { verdict: 'unknown', source: 'LOLS' }
    : await deps.spamDb(user.id)
  // Админ уже говорил ".разбан" про этого человека: база не повод банить снова.
  const exempt =
    check.verdict === 'banned' && (await safe(() => deps.store?.isExempt(user.id), false))
  const lols: LolsVerdict = exempt ? 'clean' : check.verdict
  const cfg = isEnforced(deps, chat.id) ? deps.cfg : { ...deps.cfg, ban: false }
  const plan: JoinPlan = planJoin({ isBot: Boolean(user.is_bot), lols }, cfg)

  let error = ''
  try {
    if (plan.effective === 'ban') await deps.api.banMember(chat.id, user.id)
  } catch (err) {
    error = `\n⚠️ Ошибка применения: ${err instanceof Error ? err.message : String(err)}`
  }

  if (plan.intent === 'skip') return // боты и прочее - не шумим в журнале
  // Не забаненных запоминаем: база может узнать о них позже, тогда сработает перепроверка.
  if (plan.intent === 'pass') {
    await safe(() => deps.store?.recordJoin(String(chat.id), user.id, deps.nowSec()), undefined)
  }
  // Одна строка вердикта: что нашла база и что сделано. Чистые входы тоже пишем -
  // по журналу видно, сколько народу пришло и кого база пропустила.
  const verdict =
    plan.intent === 'ban'
      ? plan.effective === 'ban'
        ? 'забанен навсегда'
        : 'был бы забанен, но бан выключен (ничего не сделано)'
      : exempt
        ? 'в базе, но исключён командой .разбан'
        : plan.reason
  // Бан применён - сообщаем в сам чат, чтобы участники и админы видели, что произошло.
  if (plan.effective === 'ban' && !error) {
    await deps.api
      .sendText(chat.id, `🚫 ${publicLabel(user)} забанен навсегда: найден в базе спамеров.`)
      .catch((err) => {
        error = `\n⚠️ Объявление в чат не отправлено: ${err instanceof Error ? err.message : String(err)}`
      })
  }
  await log(
    deps,
    `${plan.intent === 'ban' ? '🚫' : '👤'} Вход в «${chat.title ?? chat.id}»: ${userLabel(user)}\n` +
      `${check.source}: ${LOLS_RU[check.verdict]} - ${verdict}${error}`,
  )
}

// База узнала о человеке уже после входа (проверка на первом сообщении или по расписанию).
async function onFlagged(
  chat: TgChat,
  userId: number,
  via: string,
  joinedAt: number,
  check: SpamCheck,
  deps: GuardDeps,
): Promise<void> {
  const store = deps.store
  if (!store) return
  const chatKey = String(chat.id)
  if (await safe(() => store.isExempt(userId), false)) {
    await safe(() => store.forget(chatKey, userId), false)
    return
  }
  // Ушёл сам, уже забанен или админ: действовать не над кем.
  const member = await deps.api.getMember(chat.id, userId).catch(() => null)
  const inChat =
    member && (member.status === 'member' || (member.status === 'restricted' && member.is_member))
  if (!member || !inChat) {
    await safe(() => store.forget(chatKey, userId), false)
    return
  }
  // Кто успел удалить запись, тот и действует: два параллельных вызова не забанят дважды.
  if (!(await safe(() => store.forget(chatKey, userId), false))) return

  const user = member.user
  const enforced = isEnforced(deps, chat.id) && deps.cfg.ban
  let error = ''
  if (enforced) {
    try {
      await deps.api.banMember(chat.id, userId, {
        revokeMessages: deps.nowSec() - joinedAt < REVOKE_WITHIN_SEC,
      })
    } catch (err) {
      error = `\n⚠️ Ошибка применения: ${err instanceof Error ? err.message : String(err)}`
    }
    // Бан с revokeMessages должен сам стереть всё от человека, но на практике
    // переживают форварды (баг, замечен 2026-12-06: спам-форвард остался после бана
    // по отложенной перепроверке) - поэтому вдобавок явно удаляем то, что сами видели
    // от него с момента входа (store.rememberMessage в onMessage), а не полагаемся
    // только на побочный эффект бана.
    const messageIds = await safe(() => store.takeMessages(chatKey, userId), [])
    await Promise.all(messageIds.map((id) => deps.api.deleteMessage(chat.id, id).catch(() => {})))
    if (!error) {
      await deps.api
        .sendText(chat.id, `🚫 ${publicLabel(user)} забанен навсегда: найден в базе спамеров.`)
        .catch((err) => {
          error = `\n⚠️ Объявление в чат не отправлено: ${err instanceof Error ? err.message : String(err)}`
        })
    }
  }
  const verdict = enforced ? 'забанен навсегда' : 'был бы забанен, но бан выключен'
  await log(
    deps,
    `🚫 Перепроверка в «${chat.title ?? chat.id}» (${via}): ${userLabel(user)}\n` +
      `${check.source}: в базе спамеров. Вошёл ${agoRu(deps.nowSec() - joinedAt)} назад, при входе в базе не было - ${verdict}${error}`,
  )
}

// Сообщение от недавно вошедшего: спрашиваем базу ещё раз, но не чаще раза в 10 минут.
async function onMessage(msg: TgMessage, deps: GuardDeps): Promise<boolean> {
  const store = deps.store
  if (!store || !msg.from || msg.from.is_bot) return false
  const chatKey = String(msg.chat.id)
  const joinedAt = await safe(() => store.joinedAt(chatKey, msg.from!.id), null)
  if (joinedAt === null) return false
  // Запоминаем id до рубильника частоты проверок ниже: даже сообщение, для которого
  // базу сейчас не спросили (слишком рано после прошлой проверки), должно быть
  // стёрто, если человека забанят позже - по этому сообщению или по расписанию.
  if (typeof msg.message_id === 'number') {
    await safe(
      () => store.rememberMessage(chatKey, msg.from!.id, msg.message_id!, deps.nowSec()),
      undefined,
    )
  }
  if (!(await safe(() => store.claimMessageCheck(chatKey, msg.from!.id), false))) return false
  const check = await deps.spamDb(msg.from.id)
  if (check.verdict === 'banned') {
    await onFlagged(msg.chat, msg.from.id, 'первое сообщение', joinedAt, check, deps)
  }
  return true
}

// Перепроверка по расписанию: берём тех, кому пора, и спрашиваем базу ещё раз.
async function sweep(chat: TgChat, deps: GuardDeps): Promise<void> {
  const store = deps.store
  if (!store) return
  const now = deps.nowSec()
  if (deps.sweepGate) {
    if (now - deps.sweepGate.last < SWEEP_EVERY_SEC) return
    deps.sweepGate.last = now
  }
  const due = await safe(() => store.due(String(chat.id), now, SWEEP_BATCH), [])
  await Promise.all(
    due.map(async ({ userId, joinedAt }) => {
      const check = await deps.spamDb(userId)
      if (check.verdict === 'banned') {
        await onFlagged(chat, userId, 'по расписанию', joinedAt, check, deps)
      } else {
        await safe(() => store.reschedule(String(chat.id), userId, now, joinedAt), undefined)
      }
    }),
  )
}

// .бан/.разбан (один id или несколько через пробел/запятую, ответом на сообщение
// человека, или ответом на сообщение бота - тогда id берём из его текста, см.
// ID_IN_TEXT) - бьют сразу по всем чатам из allowedChats (боевой чат, архив, комменты
// канала - весь периметр бота) и по всем переданным id. Обе только из личного DM с
// ботом (isTrustedChat), см. handleGuardUpdate.
const BAN_COMMAND = /^\.бан(?:\s+([\s\S]+))?\s*$/i
const UNBAN_COMMAND = /^\.разбан(?:\s+([\s\S]+))?\s*$/i
const ID_IN_TEXT = /\(id (\d{5,})\)/

function parseIds(text: string): number[] {
  return [...text.matchAll(/\d{5,}/g)].map((m) => Number(m[0]))
}

function resolveTargetIds(msg: TgMessage, argsText?: string): number[] {
  const parsed = argsText ? parseIds(argsText) : []
  if (parsed.length) return parsed
  const reply = msg.reply_to_message
  if (!reply) return []
  // Ответ на сообщение бота (журнал/вход): там есть "(id N)" в тексте, а from - сам
  // бот, не тот человек, над кем команда.
  if (reply.from?.is_bot) {
    const m = ID_IN_TEXT.exec(String(reply.text ?? ''))
    return m ? [Number(m[1])] : []
  }
  return reply.from?.id ? [reply.from.id] : []
}

interface ChatOutcome {
  chatId: number
  ok: boolean
  error: string
}

async function actEverywhere(
  deps: GuardDeps,
  apply: (chatId: number) => Promise<void>,
): Promise<ChatOutcome[]> {
  return Promise.all(
    [...deps.allowedChats].map(async (chatIdStr) => {
      const chatId = Number(chatIdStr)
      try {
        await apply(chatId)
        return { chatId, ok: true, error: '' }
      } catch (err) {
        return { chatId, ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }),
  )
}

// Короткий ответ: "✅/⚠️ бан 123: 3/3", детали по чатам - только если что-то не прошло.
function summarize(label: string, targetId: number, outcomes: ChatOutcome[]): string {
  const failed = outcomes.filter((o) => !o.ok)
  const head = `${failed.length ? '⚠️' : '✅'} ${label} ${targetId}: ${outcomes.length - failed.length}/${outcomes.length}`
  return head + failed.map((f) => `\n${f.chatId}: ${f.error}`).join('')
}

const NO_TARGET =
  '⚠️ нужен id (можно несколько через пробел/запятую), ответ на сообщение человека, или ответ на сообщение бота с id в тексте'

// Общий прогон для .бан/.разбан: каждый id - по всем чатам параллельно, потом короткий
// ответ. Один id - одна строка, как раньше. Несколько id и все прошли без ошибок -
// одна сводная строка на всех (это и просили: "успех 3/3"), а не N одинаковых строк.
// Есть хоть одна ошибка - разворачиваем в строку на каждый id, чтобы было видно, где.
async function actOnMany(
  deps: GuardDeps,
  label: string,
  targetIds: number[],
  apply: (chatId: number, targetId: number) => Promise<void>,
  afterEach: (targetId: number) => Promise<void>,
): Promise<string> {
  const perId = await Promise.all(
    targetIds.map(async (targetId) => {
      const outcomes = await actEverywhere(deps, (chatId) => apply(chatId, targetId))
      await safe(() => afterEach(targetId), undefined)
      return { targetId, outcomes }
    }),
  )
  if (targetIds.length === 1) return summarize(label, targetIds[0], perId[0].outcomes)
  const allOk = perId.every((p) => p.outcomes.every((o) => o.ok))
  if (allOk) {
    const total = perId[0].outcomes.length
    return `✅ ${label} ${targetIds.length} id: ${total}/${total}`
  }
  return perId.map((p) => summarize(label, p.targetId, p.outcomes)).join('\n')
}

async function onBanCommand(msg: TgMessage, deps: GuardDeps): Promise<boolean> {
  const m = BAN_COMMAND.exec(String(msg.text ?? '').trim())
  if (!m) return false
  const targetIds = resolveTargetIds(msg, m[1])
  if (!targetIds.length) {
    await deps.api.sendText(msg.chat.id, NO_TARGET).catch(() => {})
    return true
  }
  const text = await actOnMany(
    deps,
    'бан',
    targetIds,
    (chatId, targetId) => deps.api.banMember(chatId, targetId, { revokeMessages: true }),
    async (targetId) => {
      await Promise.all([...deps.allowedChats].map((c) => deps.store?.forget(c, targetId)))
    },
  )
  await deps.api.sendText(msg.chat.id, text).catch(() => {})
  return true
}

async function onUnbanCommand(msg: TgMessage, deps: GuardDeps): Promise<boolean> {
  const m = UNBAN_COMMAND.exec(String(msg.text ?? '').trim())
  if (!m) return false
  const targetIds = resolveTargetIds(msg, m[1])
  if (!targetIds.length) {
    await deps.api.sendText(msg.chat.id, NO_TARGET).catch(() => {})
    return true
  }
  const text = await actOnMany(
    deps,
    'разбан',
    targetIds,
    (chatId, targetId) => deps.api.unbanMember(chatId, targetId),
    // Админ решил, что база ошиблась: ни перепроверка, ни повторный вход не банят снова.
    async (targetId) => {
      await Promise.all([...deps.allowedChats].map((c) => deps.store?.forget(c, targetId)))
      await deps.store?.exempt(targetId)
    },
  )
  await deps.api.sendText(msg.chat.id, text).catch(() => {})
  return true
}

export async function handleGuardUpdate(update: TgUpdate, deps: GuardDeps): Promise<GuardResult> {
  const cm = update.chat_member
  if (cm && deps.allowedChats.has(String(cm.chat?.id)) && isJoin(cm)) {
    await onJoin(cm, deps)
    await sweep(cm.chat, deps)
    return 'join'
  }
  const msg = update.message
  if (msg) {
    // .бан/.разбан существуют только в личке с ботом (владелец её одна и есть).
    if (isTrustedChat(deps, msg.chat.id) && typeof msg.text === 'string') {
      if (await onBanCommand(msg, deps)) return 'command'
      if (await onUnbanCommand(msg, deps)) return 'command'
    }
    const chatKey = String(msg.chat?.id)
    if (deps.allowedChats.has(chatKey)) {
      const checked = await onMessage(msg, deps)
      await sweep(msg.chat, deps)
      return checked ? 'recheck' : 'ignored'
    }
  }
  return 'ignored'
}
