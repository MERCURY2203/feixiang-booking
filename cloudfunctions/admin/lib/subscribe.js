// 客人的微信服務通知（訂閱消息，澄清 P5–P9、技術方案「關鍵機制 11」）
// 三種：start 開場提醒、refund 退款通知、game 球局變動。
// 客人每點一次「允許」只能收一條，所以每張訂單每種最多發一條：
// 先做條件更新「還沒發過才改成已發」，改成功的那一次才真正發送。
// 模板編號和欄位放在雲函數環境變量（TPL_START、TPL_START_FIELDS 等），沒填的那種不詢問、不發。
const u = require('./util')

const HOUR = 60 * 60 * 1000
const REMIND_BEFORE = HOUR // 開始前 1 小時提醒（澄清 P6）
const KINDS = ['start', 'refund', 'game']
const ENV = { start: 'TPL_START', refund: 'TPL_REFUND', game: 'TPL_GAME' }
const SUB = { start: 'subStart', refund: 'subRefund', game: 'subGame' } // 客人允許了
const SENT = { start: 'sentStart', refund: 'sentRefund', game: 'sentGame' } // 已經發過

function tmplId(kind) {
  return process.env[ENV[kind]] || ''
}

function fieldKeys(kind) {
  return String(process.env[`${ENV[kind]}_FIELDS`] || '').split(',').map(s => s.trim()).filter(Boolean)
}

// 卡片的開始時間：場地、球局、固定日期活動；長期券沒有
function itemStart(i) {
  if (i.kind === 'court' || i.kind === 'game') return i.startAt || 0
  if (i.kind === 'product' && i.fixedDate) return i.activityStartAt || 0
  return 0
}

// 這張卡片還算數（沒退完）
function itemLive(i) {
  if (i.kind === 'product') return i.qty - (i.refundedQty || 0) - (i.refundingQty || 0) - (i.verifiedQty || 0) > 0
  return (i.refundedFee || 0) < i.price && i.status !== 'closed'
}

// 最早還沒開始的一場（已退款的跳過）
function nextStart(items, now) {
  const list = items.filter(i => itemLive(i) && itemStart(i) > now).sort((a, b) => itemStart(a) - itemStart(b))
  return list.length ? list[0] : null
}

function firstStartAt(items) {
  const s = items.map(itemStart).filter(Boolean)
  return s.length ? Math.min(...s) : 0
}

// 這張訂單現在可以詢問哪幾種（已允許、已發過、沒填模板的不問）
function kindsFor(order, items, now) {
  const out = []
  for (const kind of KINDS) {
    if (!tmplId(kind) || order[SUB[kind]] || order[SENT[kind]]) continue
    if (kind === 'start') {
      const n = nextStart(items, now)
      if (!n || itemStart(n) - REMIND_BEFORE <= now) continue // 離開始不到 1 小時：不提醒（澄清 P6）
    }
    if (kind === 'game' && !items.some(i => i.kind === 'game')) continue
    out.push({ kind, tmplId: tmplId(kind) })
  }
  return out
}

// ---------- 欄位格式（按模板欄位名前綴，符合微信的內容限制） ----------

function bjTime(ts) {
  const d = new Date(ts + 8 * HOUR)
  return `${d.getUTCFullYear()}-${u.pad(d.getUTCMonth() + 1)}-${u.pad(d.getUTCDate())} ${u.pad(d.getUTCHours())}:${u.pad(d.getUTCMinutes())}`
}

function asText(v) {
  if (v && typeof v === 'object') {
    if ('ts' in v) return bjTime(v.ts)
    if ('fen' in v) return u.formatFen(v.fen)
    return String(v.text || v.short || '')
  }
  return String(v == null ? '' : v)
}

function cut(s, n) {
  return Array.from(s).slice(0, n).join('')
}

function format(key, v) {
  const type = key.replace(/\d+$/, '')
  if ((type === 'time' || type === 'date') && v && 'ts' in v) return bjTime(v.ts)
  if (type === 'amount' && v && 'fen' in v) return `${(v.fen / 100).toFixed(2)}元`
  const s = asText(v)
  if (type === 'character_string') return s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  // phrase（狀態類，最多 5 個字）：有短詞就用短詞（澄清 P11）
  if (type === 'phrase') return cut(v && v.short ? v.short : s, 5)
  if (type === 'name') return cut(s, 10)
  if (type === 'number') return s.replace(/[^\d.]/g, '').slice(0, 32)
  return cut(s, 20)
}

async function send(cloud, order, kind, values) {
  const keys = fieldKeys(kind)
  const data = {}
  keys.forEach((k, i) => {
    if (i < values.length) data[k] = { value: format(k, values[i]) }
  })
  try {
    await cloud.openapi.subscribeMessage.send({
      touser: order.openid, templateId: tmplId(kind), page: `pages/order/detail/index?id=${order._id}`, data
    })
    return true
  } catch (e) {
    console.error('subscribeMessage', kind, order._id, e && (e.errCode || e.message))
    return false
  }
}

// 搶「發送權」：允許了、還沒發過才改成已發；改成功才發（重複觸發、同時觸發都只發一條）
async function claim(db, orderId, kind, extra) {
  const _ = db.command
  const res = await db.collection('orders')
    .where({ _id: orderId, [SUB[kind]]: true, [SENT[kind]]: _.neq(true) })
    .update({ data: { [SENT[kind]]: true, [`${SENT[kind]}At`]: Date.now(), ...(extra || {}) } })
  return res.stats.updated === 1
}

async function loadOrder(db, orderId) {
  try {
    return (await db.collection('orders').doc(orderId).get()).data
  } catch (e) {
    return null
  }
}

// ---------- 三種通知 ----------

// 退款通知：每張訂單第一次退款成功時（澄清 P7）
async function refund(cloud, db, order, amount, reason) {
  if (!tmplId('refund') || !order) return false
  if (!(await claim(db, order._id, 'refund'))) return false
  // 第二欄是「退款狀態」：只能寫短詞時寫「退款成功」，能寫長句時寫原因（澄清 P11）
  return send(cloud, order, 'refund', [{ fen: amount }, { text: reason || '退款成功，已原路退回', short: '退款成功' }, order._id, { ts: Date.now() }])
}

// 球局變動：候補補上、球局取消、被移出。模板「组局状态提醒」：组局标题、组局状态、开始时间、温馨提示（澄清 P11）
const GAME_CHANGE = {
  promoted: { status: '候补成功', tip: '你已报名这场球局，请准时到场哦~' },
  cancelled: { status: '已取消', tip: '球局已取消，报名费全额原路退回' },
  kicked: { status: '已移出', tip: '你已被移出球局，报名费全额原路退回' }
}

async function gameChange(cloud, db, orderId, title, change, startAt) {
  if (!tmplId('game')) return false
  const c = GAME_CHANGE[change]
  if (!c) return false
  const order = await loadOrder(db, orderId)
  if (!order || !(await claim(db, orderId, 'game'))) return false
  return send(cloud, order, 'game', [{ text: title }, { text: c.status, short: c.status }, { ts: startAt }, { text: c.tip }])
}

function startTitle(items, first) {
  const at = itemStart(first)
  if (first.kind === 'court') {
    const courts = [...new Set(items.filter(i => i.kind === 'court' && itemLive(i) && i.startAt === at).map(i => i.court))].sort((a, b) => a - b)
    return `羽毛球场 ${courts.map(c => `${c}号`).join('、')}场`
  }
  if (first.kind === 'game') return `球局 ${first.name}`
  return first.name
}

// 開場提醒（定時任務每分鐘）：允許了、沒發過、最早一場在 1 小時內（澄清 P6）
async function remindStarts(cloud, db, now, timeLeft, getItems) {
  if (!tmplId('start')) return
  const _ = db.command
  const res = await db.collection('orders')
    .where({ subStart: true, sentStart: _.neq(true), status: 'active', firstStartAt: _.gt(0).and(_.lte(now + REMIND_BEFORE)) })
    .limit(50).get()
  for (const o of res.data) {
    if (!timeLeft()) return
    try {
      const items = await getItems(db, o._id)
      const first = nextStart(items, now)
      if (!first) {
        await db.collection('orders').doc(o._id).update({ data: { firstStartAt: 0 } }) // 都開始或都退了：不再提醒
        continue
      }
      const at = itemStart(first)
      if (at - REMIND_BEFORE > now) {
        await db.collection('orders').doc(o._id).update({ data: { firstStartAt: at } }) // 最早一場退了：改提醒下一場
        continue
      }
      // 付款時離開始已不到 1 小時：不發（澄清 P6）
      if ((o.payTime || o.createdAt || 0) >= at - REMIND_BEFORE) {
        await db.collection('orders').doc(o._id).update({ data: { firstStartAt: 0 } })
        continue
      }
      if (!(await claim(db, o._id, 'start'))) continue
      await send(cloud, o, 'start', [{ text: startTitle(items, first) }, { ts: at }, { text: '飞翔球馆' }, { text: '请提前到场，祝你打球愉快' }])
    } catch (e) {
      console.error('remindStart', o._id, e)
    }
  }
}

module.exports = { GAME_CHANGE, KINDS, SUB, SENT, REMIND_BEFORE, tmplId, kindsFor, firstStartAt, itemStart, nextStart, format, refund, gameChange, remindStarts }
