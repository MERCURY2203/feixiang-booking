// 自動回歸測試：node tests/run.js
// 用假的雲開發環境（tests/fake-cloud.js）真實執行雲函數代碼，重現 Codex 檢查報告（2026-11-04）裡的 R1–R12 等問題，
// 確認修正後不再發生。全部通過時最後一行顯示「全部通過」，有失敗時退出碼為 1。
process.env.MCH_ID = '1900000000' // 走「真實支付」代碼路徑（支付由假微信支付處理）
process.env.PAY_MODE = ''

const assert = require('assert')
const path = require('path')
const F = require('./fake-cloud')
const { clock, store, wechat, call } = F

if (process.argv.includes('--sync')) require('../scripts/sync-shared')

const booking = F.loadFn('booking')
const admin = F.loadFn('admin')
const payNotify = F.loadFn('payNotify')
const timer = F.loadFn('timer')
const user = F.loadFn('user')

const BASE = Date.UTC(2026, 10, 10, 2, 0, 0) // 2026-11-10 10:00 北京時間
const D = '2026-11-11'
const MIN = 60 * 1000

function seed() {
  store.reset()
  wechat.reset()
  clock.now = BASE
  store.write('users', 'uA', { openid: 'oA', role: 'customer', phone: '13800001111', nickname: 'A', avatar: 'cloud://a', phoneBoundAt: BASE })
  store.write('users', 'uB', { openid: 'oB', role: 'customer', phone: '13800002222', nickname: 'B', phoneBoundAt: BASE })
  store.write('users', 'uO', { openid: 'oO', role: 'owner', phone: '13900000000', nickname: '老板' })
  store.write('products', 'p1', {
    name: '畅打券', price: 5000, stock: 10, soldCount: 0, onShelf: true, images: ['cloud://p1'], desc: '',
    fixedDate: false, activityDate: '', activityStartAt: 0, sort: 0, createdAt: 0
  })
  store.write('products', 'p2', {
    name: '周三活动', price: 8800, stock: 5, soldCount: 0, onShelf: true, images: ['cloud://p2'], desc: '',
    fixedDate: true, activityDate: D, activityStartAt: Date.UTC(2026, 10, 11, 11, 0, 0), sort: 0, createdAt: 0
  })
}

const court = (c, h, date = D) => ({ type: 'court', date, court: c, hour: h })
const product = (id, qty = 1) => ({ type: 'product', productId: id, qty })
const doc = (c, id) => store.read(c, id).doc
const all = c => store.all(c)

function must(res) {
  if (!res || !res.ok) throw new Error(`期望成功，實際：${JSON.stringify(res)}`)
  return res.data
}
function mustFail(res, re) {
  assert(res && !res.ok, `期望失敗，實際成功：${JSON.stringify(res)}`)
  if (re) assert(re.test(res.message), `錯誤訊息不符：${res.message}`)
  return res
}

async function checkout(openid, items) {
  return call(booking, openid, { action: 'checkout', items })
}
async function payAndNotify(orderId) {
  wechat.pay(orderId)
  const r = await call(payNotify, '', { outTradeNo: orderId, returnCode: 'SUCCESS', resultCode: 'SUCCESS' })
  assert.strictEqual(r.errcode, 0)
}
async function buy(openid, items) {
  const o = must(await checkout(openid, items))
  await payAndNotify(o.orderId)
  return o.orderId
}
const itemsOf = orderId => all('order_items').filter(i => i.orderId === orderId)
async function runTimer() {
  return call(timer, '', {})
}

// 每張訂單：總額 = 卡片金額相加；已退金額 = 微信實際退款
function checkInvariants() {
  for (const o of all('orders')) {
    const sum = itemsOf(o._id).reduce((s, i) => s + i.price * i.qty, 0)
    assert.strictEqual(o.totalFee, sum, `訂單 ${o._id} 總額 ${o.totalFee} ≠ 卡片合計 ${sum}`)
    const settledRefunds = all('refunds').filter(r => r.orderId === o._id && r.status === 'success').reduce((s, r) => s + r.amount, 0)
    assert.strictEqual(o.refundedFee || 0, settledRefunds, `訂單 ${o._id} 已退金額與退款記錄不符`)
    assert(wechat.refundedTotal(o._id) <= o.totalFee, `訂單 ${o._id} 微信退款超過付款`)
    for (const i of itemsOf(o._id)) {
      if (i.kind === 'product') {
        const avail = i.qty - (i.verifiedQty || 0) - (i.refundedQty || 0) - (i.expiredQty || 0) - (i.refundingQty || 0)
        assert(avail >= 0, `卡片 ${i._id} 可用張數為負`)
      }
    }
  }
  for (const p of all('products')) assert(p.stock >= 0, `商品 ${p._id} 庫存為負`)
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

// ---------------- 報告裡的問題 ----------------

test('R1 同一張待支付訂單同時取消兩次，庫存只退回一次', async () => {
  const o = must(await checkout('oA', [product('p1', 1)]))
  assert.strictEqual(doc('products', 'p1').stock, 9)
  await Promise.all([
    call(booking, 'oA', { action: 'cancel', orderId: o.orderId }),
    call(booking, 'oA', { action: 'cancel', orderId: o.orderId })
  ])
  assert.strictEqual(doc('products', 'p1').stock, 10)
  assert.strictEqual(doc('products', 'p1').soldCount, 0)
  assert.strictEqual(doc('orders', o.orderId).status, 'cancelled')
})

test('R2 已取消的訂單晚到付款，不會復活、不會重複賣出，並全額退款', async () => {
  const a = must(await checkout('oA', [court(1, 10)]))
  must(await call(booking, 'oA', { action: 'cancel', orderId: a.orderId }))
  const bId = await buy('oB', [court(1, 10)])
  await payAndNotify(a.orderId) // A 在微信付款窗口仍開著時付了款
  const A = doc('orders', a.orderId)
  assert.strictEqual(A.status, 'timeout_refunded')
  assert.strictEqual(A.refundState, 'success')
  assert.strictEqual(wechat.refundedTotal(a.orderId), A.totalFee)
  assert.strictEqual(doc('orders', bId).status, 'active')
  const lock = doc('slot_locks', `${D}_1_10`)
  assert.strictEqual(lock.orderId, bId)
  assert.strictEqual(lock.status, 'booked')
})

test('R2b 付款確認與別人下單同時發生，場地只屬於一個人', async () => {
  const a = must(await checkout('oA', [court(2, 10)]))
  must(await call(booking, 'oA', { action: 'cancel', orderId: a.orderId }))
  wechat.pay(a.orderId)
  const [, b] = await Promise.all([
    call(payNotify, '', { outTradeNo: a.orderId }),
    checkout('oB', [court(2, 10)])
  ])
  const A = doc('orders', a.orderId)
  assert.strictEqual(A.status, 'timeout_refunded')
  if (b.ok) assert.strictEqual(doc('slot_locks', `${D}_2_10`).orderId, b.data.orderId)
})

test('R3 退款回覆丟失後重試，用同一個退款單號，只退一次', async () => {
  const id = await buy('oA', [court(3, 10)])
  const it = itemsOf(id)[0]
  wechat.loseNextRefundResponse = true
  const r1 = must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id }))
  assert.strictEqual(r1.processing, true)
  mustFail(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id }))
  mustFail(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: it._id, amount: it.price }] }), /退款中/)
  clock.now += 2 * MIN
  await runTimer()
  assert.strictEqual(new Set(wechat.refundCalls).size, 1, `出現多個退款單號：${wechat.refundCalls}`)
  assert.strictEqual(wechat.refundedTotal(id), it.price)
  assert.strictEqual(doc('order_items', it._id).refundedFee, it.price)
  assert.strictEqual(doc('orders', id).refundedFee, it.price)
  assert.strictEqual(doc('orders', id).status, 'refunded')
  assert.strictEqual(doc('slot_locks', `${D}_3_10`), null)
})

test('R4 未付款訂單的券碼不能核銷', async () => {
  const o = must(await checkout('oA', [product('p1', 2)]))
  const it = itemsOf(o.orderId)[0]
  mustFail(await call(admin, 'oO', { action: 'verifyLookup', code: it.code }))
  mustFail(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1 }))
  assert.strictEqual(doc('order_items', it._id).verifiedQty, 0)
})

test('R5 退款與核銷同時進行，最多只有一個成功，張數不會變負', async () => {
  const id = await buy('oA', [product('p1', 1)])
  const it = itemsOf(id)[0]
  const [r, v] = await Promise.all([
    call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }),
    call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1 })
  ])
  assert.strictEqual([r.ok, v.ok].filter(Boolean).length, 1, `退款 ${r.ok}／核銷 ${v.ok}`)
  const x = doc('order_items', it._id)
  assert.strictEqual((x.verifiedQty || 0) + (x.refundedQty || 0), 1)
})

test('R6 不存在的場地、非整點時段不能報價或下單', async () => {
  const q = must(await call(booking, 'oA', { action: 'quote', items: [court(999, 10), court(1, 10.5), court(1, 10, '2026/11/11')] }))
  assert(q.every(i => !i.valid))
  mustFail(await checkout('oA', [court(999, 10)]))
  mustFail(await checkout('oA', [court(1, 10.5)]))
  mustFail(await checkout('oA', [product('p1', 1.5)]))
  mustFail(await checkout('oA', [product('p1', -1)]))
  assert.strictEqual(all('orders').length, 0)
})

test('R7 偽造的付款通知不能把未付款訂單變成已付款', async () => {
  const o = must(await checkout('oA', [court(4, 10)]))
  const total = doc('orders', o.orderId).totalFee
  await call(payNotify, 'oA', { outTradeNo: o.orderId, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: total, timeEnd: '20261110100100' })
  await call(payNotify, '', { outTradeNo: o.orderId, returnCode: 'SUCCESS', resultCode: 'SUCCESS', totalFee: total, timeEnd: '20261110100100' })
  assert.strictEqual(doc('orders', o.orderId).status, 'pending')
  assert.strictEqual(doc('slot_locks', `${D}_4_10`).status, 'pending')
})

test('R8 一年未訂場自動刪除：用戶、訂單、核銷記錄裡的手機號都刪除，頭像暱稱也刪除', async () => {
  const id = await buy('oA', [product('p1', 2)])
  const it = itemsOf(id)[0]
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1 }))
  clock.now = Date.UTC(2027, 10, 12, 19, 0, 0) // 2027-11-13 03:00 北京時間
  store.write('users', 'uB', { ...doc('users', 'uB'), phoneBoundAt: clock.now - 10 * 24 * 3600e3 }) // B 10 天前才綁定
  await runTimer()
  const A = doc('users', 'uA')
  assert.strictEqual(A.phone, '')
  assert.strictEqual(A.nickname, '')
  assert.strictEqual(A.avatar, '')
  assert.strictEqual(doc('orders', id).phone, '')
  assert(all('verify_logs').every(l => l.phone === ''))
  assert.strictEqual(doc('users', 'uB').phone, '13800002222', '綁定未滿一年的不能刪')
  const list = must(await call(admin, 'oO', { action: 'orders' }))
  assert.strictEqual(list.list.find(o => o._id === id).phone, '已注销用户')
})

test('R9 固定日期活動過期後不能查到或核銷，未使用張數自動退款並記為已過期', async () => {
  const id = await buy('oA', [product('p2', 2)])
  const it = itemsOf(id)[0]
  clock.now = Date.UTC(2026, 10, 12, 2, 0, 0) // 活動日的第二天
  mustFail(await call(admin, 'oO', { action: 'verifyLookup', code: it.code }), /过期/)
  mustFail(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1 }), /过期/)
  await runTimer()
  const x = doc('order_items', it._id)
  assert.strictEqual(x.expiredQty, 2)
  assert.strictEqual(x.refundedQty || 0, 0)
  assert.strictEqual(x.codeActive, false)
  assert.strictEqual(wechat.refundedTotal(id), 2 * 8800)
})

test('R10 同一客人同時結算兩次，只產生一張待支付訂單', async () => {
  const [a, b] = await Promise.all([checkout('oA', [court(5, 10)]), checkout('oA', [court(6, 10)])])
  assert.strictEqual([a.ok, b.ok].filter(Boolean).length, 1)
  assert.strictEqual(all('orders').filter(o => o.userId === 'uA' && o.status === 'pending').length, 1)
  const loser = a.ok ? b : a
  assert.strictEqual(loser.code, 'HAS_PENDING')
  // 被拒的那次不能留下任何佔用
  assert.strictEqual(all('slot_locks').length, 1)
})

test('R11 編輯商品時不會把編輯期間賣出的庫存加回來', async () => {
  const form = must(await call(admin, 'oO', { action: 'productGet', id: 'p1' }))
  await buy('oB', [product('p1', 1)])
  const base = { _id: 'p1', name: '畅打券（新）', images: form.images, price: form.price, desc: '', fixedDate: false, onShelf: true, opId: 'op1' }
  must(await call(admin, 'oO', { action: 'productSave', product: { ...base, stock: 10, stockFrom: form.stock } }))
  assert.strictEqual(doc('products', 'p1').stock, 9)
  assert.strictEqual(doc('products', 'p1').name, '畅打券（新）')
  must(await call(admin, 'oO', { action: 'productSave', product: { ...base, opId: 'op2', stock: 15, stockFrom: 10 } }))
  assert.strictEqual(doc('products', 'p1').stock, 14)
  mustFail(await call(admin, 'oO', { action: 'productSave', product: { ...base, opId: 'op3', stock: 0, stockFrom: 20 } }), /库存/)
})

test('R12 結算時老闆改價：訂單總額永遠等於卡片金額相加', async () => {
  for (let n = 0; n < 6; n++) {
    seed()
    const price = 6000 + n
    const [c] = await Promise.all([
      checkout('oA', [product('p1', 2), court(7, 10)]),
      call(admin, 'oO', { action: 'productSave', product: { _id: 'p1', name: '畅打券', images: ['cloud://p1'], price, stock: 10, stockFrom: 10, desc: '', fixedDate: false, onShelf: true } })
    ])
    checkInvariants()
    if (c.ok) {
      const it = itemsOf(c.data.orderId).find(i => i.kind === 'product')
      assert([5000, price].includes(it.price))
    }
  }
})

// ---------------- 複查報告（2026-11-04-recheck）N1–N7 ----------------

test('N1 同一筆退款兩個處理者交錯：晚到的網絡錯誤不會覆蓋成功狀態，也不會重複記帳', async () => {
  const id = await buy('oA', [court(3, 14)])
  const it = itemsOf(id)[0]
  let release
  const gate = new Promise(r => (release = r))
  let first = true
  wechat.refundHook = async () => {
    if (!first) return
    first = false
    await gate // 第一個處理者：微信已受理，但回覆卡住
    throw new Error('delayed network failure')
  }
  const a = call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id })
  for (let i = 0; i < 50 && !wechat.refundCalls.length; i++) await F.tick()
  clock.now += 2 * MIN
  await runTimer() // 第二個處理者用同一單號重試並結算
  assert.strictEqual(doc('refunds', `${id}R01`).status, 'success')
  release()
  await a
  assert.strictEqual(doc('refunds', `${id}R01`).status, 'success', '晚到的錯誤把成功改回了不明')
  clock.now += 2 * MIN
  await runTimer()
  assert.strictEqual(doc('orders', id).refundedFee, it.price)
  assert.strictEqual(doc('order_items', it._id).refundedFee, it.price)
  assert.strictEqual(wechat.refundedTotal(id), it.price)
})

test('N2（預期設計）協商部分退款：只退部分金額後該券結案，不能再退差額', async () => {
  const id = await buy('oA', [product('p1', 1)])
  const it = itemsOf(id)[0]
  must(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: it._id, qty: 1, amount: 1000 }] }))
  assert.strictEqual(doc('orders', id).status, 'refunded')
  mustFail(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: it._id, qty: 0, amount: 4000 }] }))
  assert.strictEqual(wechat.refundedTotal(id), 1000)
})

test('N3 同一個商品表單重複提交（連按或網絡重送），庫存只調整一次', async () => {
  const p = { _id: 'p1', name: '畅打券', images: ['cloud://p1'], price: 5000, desc: '', fixedDate: false, onShelf: true, stock: 15, stockFrom: 10, opId: 'formA' }
  const [r1, r2] = await Promise.all([
    call(admin, 'oO', { action: 'productSave', product: p }),
    call(admin, 'oO', { action: 'productSave', product: p })
  ])
  assert(r1.ok && r2.ok)
  must(await call(admin, 'oO', { action: 'productSave', product: p }))
  assert.strictEqual(doc('products', 'p1').stock, 15)
  mustFail(await call(admin, 'oO', { action: 'productSave', product: { ...p, stock: 18 } }), /重新打开/)
  mustFail(await call(admin, 'oO', { action: 'productSave', product: { ...p, stock: 18, opId: '' } }), /重新打开/)
})

const stripField = (coll, id, field) => {
  const d = doc(coll, id)
  delete d[field]
  delete d._id
  store.write(coll, id, d)
}

test('N4 舊結構待支付訂單（沒有 itemIds）取消時，照樣放出場地、退回庫存', async () => {
  const o = must(await checkout('oA', [court(4, 14), product('p1', 1)]))
  stripField('orders', o.orderId, 'itemIds')
  must(await call(booking, 'oA', { action: 'cancel', orderId: o.orderId }))
  assert.strictEqual(doc('orders', o.orderId).status, 'cancelled')
  assert.strictEqual(doc('slot_locks', `${D}_4_14`), null)
  assert.strictEqual(doc('products', 'p1').stock, 10)
})

test('N5 舊結構已付款訂單（沒有 itemIds）不會被誤判為已全額退款', async () => {
  const id = await buy('oA', [court(5, 14)])
  stripField('orders', id, 'itemIds')
  must(await call(booking, 'oA', { action: 'orderDetail', orderId: id }))
  await runTimer()
  assert.strictEqual(doc('orders', id).status, 'active')
  // 卡片完全找不到時，阻止轉換而不是當成全退
  const saved = itemsOf(id)[0]
  store.write('order_items', saved._id, null)
  stripField('orders', id, 'itemIds')
  await call(booking, 'oA', { action: 'orderDetail', orderId: id })
  assert.strictEqual(doc('orders', id).status, 'active')
  const { _id, ...rest } = saved
  store.write('order_items', _id, rest)
})

test('N6 舊核銷記錄（沒有 userId）：註銷和一年自動刪除都能刪掉手機號', async () => {
  const idA = await buy('oA', [product('p1', 1)])
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: itemsOf(idA)[0]._id, qty: 1 }))
  const idB = await buy('oB', [product('p1', 2)])
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: itemsOf(idB)[0]._id, qty: 1 }))
  for (const l of all('verify_logs')) stripField('verify_logs', l._id, 'userId')
  must(await call(user, 'oA', { action: 'deleteAccount' }))
  assert(all('verify_logs').filter(l => l.orderId === idA).every(l => l.phone === ''))
  assert(all('verify_logs').filter(l => l.orderId === idB).every(l => l.phone === '13800002222'))
  clock.now = Date.UTC(2027, 10, 12, 19, 0, 0)
  await runTimer()
  assert(all('verify_logs').every(l => l.phone === ''))
})

test('N7 新券碼不會與未登記的舊有效券碼重複', async () => {
  store.write('order_items', 'OLD_ITEM', { orderId: 'OLD', kind: 'product', code: '111111', codeActive: true, qty: 1, price: 100 })
  const real = Math.random
  let n = 0
  Math.random = () => (n++ < 12 ? 0.15 : real())
  try {
    const id = await buy('oA', [product('p1', 1)])
    assert.notStrictEqual(itemsOf(id)[0].code, '111111')
  } finally {
    Math.random = real
  }
})

test('數據遷移 initdb：補 itemIds、補 userId、登記舊券碼並處理重碼；重複執行不再改動', async () => {
  const initdb = F.loadFn('initdb')
  const idA = await buy('oA', [product('p1', 1), court(6, 14)])
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: itemsOf(idA).find(i => i.kind === 'product')._id, qty: 1 }))
  stripField('orders', idA, 'itemIds')
  for (const l of all('verify_logs')) stripField('verify_logs', l._id, 'userId')
  store.write('order_items', 'OLD1', { orderId: 'OLDO', kind: 'product', code: '222222', codeActive: true, qty: 1, price: 100 })
  store.write('order_items', 'OLD2', { orderId: 'OLDO', kind: 'product', code: '222222', codeActive: true, qty: 1, price: 100 })
  const r1 = await call(initdb, '', {})
  assert(r1.ok && r1.migration.done)
  assert.deepStrictEqual(doc('orders', idA).itemIds, itemsOf(idA).map(i => i._id).sort())
  assert(all('verify_logs').every(l => l.userId === 'uA'))
  assert.strictEqual(r1.migration.codesChanged.length, 1)
  assert.notStrictEqual(doc('order_items', 'OLD1').code, doc('order_items', 'OLD2').code)
  for (const it of all('order_items').filter(i => i.kind === 'product')) assert.strictEqual(doc('coupon_codes', it.code).itemId, it._id)
  const r2 = await call(initdb, '', {})
  assert.strictEqual(r2.migration.ordersFixed + r2.migration.logsFixed + r2.migration.codesRegistered + r2.migration.codesChanged.length, 0)
})

test('退款受理後用退款查詢確認到帳；異常時通知管理端', async () => {
  const id = await buy('oA', [court(7, 14), court(7, 15)])
  const [c1, c2] = itemsOf(id)
  must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: c1._id }))
  wechat.refundStatus[`${id}R02`] = 'CHANGE'
  must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: c2._id }))
  assert.strictEqual(doc('refunds', `${id}R01`).wxState, 'ACCEPTED')
  clock.now += 3 * MIN
  await runTimer()
  assert.strictEqual(doc('refunds', `${id}R01`).wxState, 'SUCCESS')
  assert.strictEqual(doc('refunds', `${id}R02`).wxState, 'ABNORMAL')
  assert(all('notices').some(n => /退款异常/.test(n.text)))
})

// ---------------- 其他關鍵流程 ----------------

test('兩人同時訂同一格，只有一人成功', async () => {
  const [a, b] = await Promise.all([checkout('oA', [court(8, 10)]), checkout('oB', [court(8, 10)])])
  assert.strictEqual([a.ok, b.ok].filter(Boolean).length, 1)
})

test('到期前已付款但沒收到通知：定時任務查單後訂單成立', async () => {
  const o = must(await checkout('oA', [court(9, 10)]))
  clock.now += 4 * MIN
  wechat.pay(o.orderId)
  clock.now += 2 * MIN
  await runTimer()
  assert.strictEqual(doc('orders', o.orderId).status, 'active')
  assert.strictEqual(doc('slot_locks', `${D}_9_10`).status, 'booked')
})

test('5 分鐘不付款：定時任務關單並放出場地，別人可以訂', async () => {
  const o = must(await checkout('oA', [court(10, 10), product('p1', 3)]))
  clock.now += 6 * MIN
  await runTimer()
  assert.strictEqual(doc('orders', o.orderId).status, 'closed')
  assert.strictEqual(doc('slot_locks', `${D}_10_10`), null)
  assert.strictEqual(doc('products', 'p1').stock, 10)
  must(await checkout('oB', [court(10, 10)]))
})

test('已過期但未關單的佔用：別人下單時先查單再放出', async () => {
  const o = must(await checkout('oA', [court(1, 11)]))
  clock.now += 6 * MIN
  must(await checkout('oB', [court(1, 11)]))
  assert.strictEqual(doc('orders', o.orderId).status, 'closed')
})

test('券碼不重複：撞號時自動換號', async () => {
  store.write('coupon_codes', '111111', { itemId: 'x', orderId: 'y' })
  const real = Math.random
  let n = 0
  Math.random = () => (n++ < 12 ? 0.15 : real())
  try {
    const id = await buy('oA', [product('p1', 1)])
    const it = itemsOf(id)[0]
    assert.notStrictEqual(it.code, '111111')
    assert.strictEqual(doc('coupon_codes', it.code).itemId, it._id)
    const v = must(await call(admin, 'oO', { action: 'verifyLookup', code: it.code }))
    assert.strictEqual(v.itemId, it._id)
  } finally {
    Math.random = real
  }
})

test('管理端部分退款、合併退款後金額一致', async () => {
  const id = await buy('oA', [court(2, 12), court(2, 13), product('p1', 3)])
  const items = itemsOf(id)
  const c1 = items.find(i => i.kind === 'court')
  const p = items.find(i => i.kind === 'product')
  must(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: c1._id, amount: 1000 }] }))
  must(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: c1._id, amount: c1.price - 1000 }, { itemId: p._id, qty: 1, amount: 5000 }] }))
  mustFail(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: c1._id, amount: 1 }] }))
  const o = doc('orders', id)
  assert.strictEqual(o.refundedFee, c1.price + 5000)
  assert.strictEqual(wechat.refundedTotal(id), c1.price + 5000)
  assert.strictEqual(doc('order_items', p._id).refundedQty, 1)
  assert.strictEqual(doc('products', 'p1').stock, 8)
  assert.strictEqual(doc('slot_locks', `${D}_2_12`), null)
  assert.strictEqual(o.status, 'active')
})

test('註銷帳號：核銷記錄的手機號一併刪除', async () => {
  const id = await buy('oA', [product('p1', 1)])
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: itemsOf(id)[0]._id, qty: 1 }))
  must(await call(user, 'oA', { action: 'deleteAccount' }))
  assert.strictEqual(doc('orders', id).phone, '')
  assert(all('verify_logs').every(l => l.phone === ''))
})

test('支付未配置時不會悄悄進入模擬支付', async () => {
  const libs = ['booking', 'admin', 'timer', 'payNotify'].map(f => path.join(__dirname, '..', 'cloudfunctions', f, 'lib', 'pay.js'))
  const shared = path.join(__dirname, '..', 'cloudfunctions', '_shared', 'pay.js')
  const fresh = env => {
    const saved = { MCH_ID: process.env.MCH_ID, PAY_MODE: process.env.PAY_MODE }
    Object.assign(process.env, env)
    delete require.cache[shared]
    const m = require(shared)
    Object.assign(process.env, saved)
    delete require.cache[shared]
    return m
  }
  const none = fresh({ MCH_ID: '', PAY_MODE: '' })
  assert.strictEqual(none.MOCK, false)
  await assert.rejects(none.unifiedOrder({}, { _id: 'x' }, 'b'), /未配置/)
  assert.strictEqual(fresh({ MCH_ID: '', PAY_MODE: 'mock' }).MOCK, true)
  assert.strictEqual(fresh({ MCH_ID: '123', PAY_MODE: 'mock' }).MOCK, false)
  // 各雲函數 lib 裡的副本必須與 _shared 一致（忘了 sync 會在這裡發現）
  const fs = require('fs')
  for (const f of fs.readdirSync(path.dirname(shared))) {
    for (const lib of libs) {
      const copy = path.join(path.dirname(lib), f)
      assert(fs.existsSync(copy) && fs.readFileSync(copy, 'utf8') === fs.readFileSync(path.join(path.dirname(shared), f), 'utf8'),
        `${path.relative(process.cwd(), copy)} 與 _shared 不一致，請執行 node scripts/sync-shared.js`)
    }
  }
})

test('訂場表格：自己訂的格子標為 mine，自己待支付的標為 mypending，別人看到的是 taken', async () => {
  const paid = await buy('oA', [court(1, 10)])
  const pend = must(await checkout('oB', [court(2, 11)]))
  const cell = (data, c, h) => data.cells[h - data.hours[0].hour][c - 1].s
  const forA = must(await call(booking, 'oA', { action: 'schedule', date: D }))
  const forB = must(await call(booking, 'oB', { action: 'schedule', date: D }))
  assert.strictEqual(cell(forA, 1, 10), 'mine')
  assert.strictEqual(cell(forA, 2, 11), 'taken')
  assert.strictEqual(cell(forB, 1, 10), 'taken')
  assert.strictEqual(cell(forB, 2, 11), 'mypending')
  assert(paid && pend)
  // 5 分鐘沒付款後，待支付的格子不再算「我的」
  clock.now += 6 * MIN
  const later = must(await call(booking, 'oB', { action: 'schedule', date: D }))
  assert.strictEqual(cell(later, 2, 11), 'free')
})

test('訂單明細：場地按日期分組、每個時段一行（時段＋場號），商品合併帶件數', async () => {
  const o = must(await checkout('oA', [court(2, 18), court(1, 20), court(1, 18), product('p1', 3)]))
  const lines = doc('orders', o.orderId).lines
  assert.strictEqual(lines.length, 2)
  const o2 = doc('orders', o.orderId)
  assert.strictEqual(lines[0].fee + lines[1].fee, o2.totalFee) // 各項金額加起來等於訂單總額（前端拆卡片用）
  delete lines[0].fee
  delete lines[1].fee
  assert.deepStrictEqual(lines[0], {
    kind: 'court', date: '11月11日',
    rows: [{ time: '18:00–19:00', court: '1号场' }, { time: '18:00–19:00', court: '2号场' }, { time: '20:00–21:00', court: '1号场' }]
  })
  assert.deepStrictEqual(lines[1], { kind: 'product', title: '畅打券', n: 3 })
  const list = must(await call(booking, 'oA', { action: 'myOrders', tab: 'all', skip: 0 }))
  assert.strictEqual(list.list[0].lines.length, 2)
  // 舊訂單沒有明細：拆摘要，不報錯
  const legacy = { ...doc('orders', o.orderId), summary: 'A；B' }
  delete legacy.lines
  store.write('orders', o.orderId, legacy)
  const old = must(await call(booking, 'oA', { action: 'myOrders', tab: 'all', skip: 0 }))
  assert(old.list[0].lines.length === 2 && old.list[0].lines[0].n === 0)
})

// ---------------- Codex 檢查報告（2026-11-11）C1–C6 ----------------

test('C1 客人確認的合計與現價不一致：不下單，要求重新確認', async () => {
  mustFail(await call(booking, 'oA', { action: 'checkout', items: [product('p1', 1)], expectTotal: 3000 }), /价格已变动/)
  assert.strictEqual(all('orders').length, 0)
  assert.strictEqual(doc('products', 'p1').stock, 10)
  const ok = must(await call(booking, 'oA', { action: 'checkout', items: [product('p1', 2)], expectTotal: 10000 }))
  assert.strictEqual(doc('orders', ok.orderId).totalFee, 10000)
})

test('C2 本地已建單但微信沒有這張單：逾時後釋放場地，客人可再下單', async () => {
  const o = must(await checkout('oA', [court(4, 10)]))
  delete wechat.orders[o.orderId] // 模擬向微信下單前中斷
  clock.now += 6 * MIN
  await runTimer()
  assert.strictEqual(doc('orders', o.orderId).status, 'closed')
  assert.strictEqual(doc('slot_locks', `${D}_4_10`), null)
  must(await checkout('oA', [court(4, 10)]))
})

test('C3 前 20 筆退款還在處理中，第 21 筆異常退款照樣會被查到', async () => {
  const ids = []
  for (let n = 0; n < 21; n++) {
    const id = await buy('oA', [court(1 + (n % 10), 9 + Math.floor(n / 10))])
    ids.push(id)
    clock.now += 1000
    must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: itemsOf(id)[0]._id }))
    wechat.refundStatus[`${id}R01`] = n === 20 ? 'CHANGE' : 'PROCESSING'
  }
  clock.now += 3 * MIN
  await runTimer() // 第一輪：最舊的 20 筆（處理中）
  await runTimer() // 第二輪：剛查過的不再佔名額，輪到第 21 筆
  assert.strictEqual(doc('refunds', `${ids[20]}R01`).wxState, 'ABNORMAL')
  assert(all('notices').some(n => /退款异常/.test(n.text)))
})

test('C4 微信拒絕自動退款（餘額不足）不耗用退款次數，恢復後仍能退成功', async () => {
  const id = await buy('oA', [product('p2', 2)])
  const it = itemsOf(id)[0]
  clock.now = Date.UTC(2026, 10, 12, 2, 0, 0)
  wechat.rejectRefunds = true
  await runTimer()
  assert.strictEqual(doc('orders', id).refundCount || 0, 0)
  assert.strictEqual(doc('order_items', it._id).refunding || '', '')
  // 剛失敗過：1 小時內不重複嘗試、不重複通知
  const n1 = all('notices').length
  clock.now += 5 * MIN
  await runTimer()
  assert.strictEqual(all('notices').length, n1)
  // 餘額恢復、1 小時後重試成功
  wechat.rejectRefunds = false
  clock.now += 61 * MIN
  await runTimer()
  assert.strictEqual(wechat.refundedTotal(id), 2 * 8800)
  assert.strictEqual(doc('order_items', it._id).expiredQty, 2)
})

test('C6 登入不建立用戶資料；同意協議後才建立並記下版本', async () => {
  const r = must(await call(user, 'oNew', { action: 'login' }))
  assert.strictEqual(r.user._id, '')
  assert.strictEqual(all('users').filter(x => x.openid === 'oNew').length, 0)
  must(await call(user, 'oNew', { action: 'agreePrivacy', version: '2026-11-06' }))
  const u = all('users').find(x => x.openid === 'oNew')
  assert(u && u.agreedPrivacyVersion === '2026-11-06')
})

test('C5 資料到期：滿 3 年的訂單匿名化、1 年前的日誌刪除，較新的不動', async () => {
  const id = await buy('oA', [court(2, 10)])
  const it = itemsOf(id)[0]
  store.write('orders', id, { ...doc('orders', id), status: 'completed' })
  store.write('audit_logs', 'old', { actorId: 'x', action: 'a', at: BASE })
  store.write('audit_logs', 'new', { actorId: 'x', action: 'a', at: Date.UTC(2029, 9, 1) })
  clock.now = Date.UTC(2029, 10, 12, 19, 0, 0) // 約 3 年後的凌晨 3 點
  await runTimer()
  const o = doc('orders', id)
  assert(o.phone === '' && o.openid === '' && o.userId === '' && o.anonymizedAt)
  assert.strictEqual(o.totalFee, it.price) // 金額保留
  assert.strictEqual(doc('order_items', it._id).userId, '')
  assert.strictEqual(doc('audit_logs', 'old'), null)
  assert(doc('audit_logs', 'new'))
})

// ---------------- Codex 複查報告（2026-11-11，B1–B7）回歸測試 ----------------

const fs = require('fs')
const vm = require('vm')
const cloudPay = require('wx-server-sdk').cloudPay
const ROOT = path.join(__dirname, '..')

// 在沙盒裡執行小程序頁面代碼，取出 Page({...}) 的物件；setData 只做最簡單的路徑賦值
// 頁面沙盒裡預設的分享模組：不是朋友圈單頁模式
const SHARE_STUB = { isSinglePage: () => false, productShare: () => ({ app: {}, timeline: {} }), BOOKING: {}, ACTIVITY: {} }
function dayTabStub(date) {
  return { top: '', bottom: date.slice(5) }
}

function loadPage(file, mods, extra = {}) {
  let page
  const req = name => {
    for (const [k, v] of Object.entries(mods)) if (name.endsWith(k)) return v
    if (name.endsWith('/share')) return SHARE_STUB
    return {}
  }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), { Page: o => (page = o), require: req, console, ...extra })
  page.data = JSON.parse(JSON.stringify(page.data))
  page.setData = (patch, cb) => {
    for (const [k, v] of Object.entries(patch)) {
      const parts = k.replace(/\[(\d+)\]/g, '.$1').split('.')
      let o = page.data
      for (const x of parts.slice(0, -1)) o = o[x]
      o[parts[parts.length - 1]] = v
    }
    if (cb) cb()
  }
  return page
}

test('B1 較早的退款失敗後，不會重用別人的退款單號；帳上已退金額 = 微信實退', async () => {
  store.write('products', 'p3', { ...doc('products', 'p1'), name: '体验券' })
  store.write('products', 'p4', { ...doc('products', 'p1'), name: '月卡' })
  const id = await buy('oA', [product('p1'), product('p3'), product('p4')])
  const [P, Q, S] = ['p1', 'p3', 'p4'].map(pid => itemsOf(id).find(i => i.productId === pid))
  const real = cloudPay.refund
  let entered, release
  const enteredP = new Promise(r => (entered = r))
  const releaseP = new Promise(r => (release = r))
  try {
    cloudPay.refund = async p => {
      if (p.outRefundNo === `${id}R01`) {
        entered()
        await releaseP
        return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'NOTENOUGH', errCodeDes: '商户余额不足' }
      }
      return real(p)
    }
    const refund = it => call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 })
    const first = refund(P)
    await enteredP
    must(await refund(Q)) // R02
    release()
    assert.strictEqual((await first).ok, false)
    must(await refund(S)) // 必須是全新的 R03，不能重用 R02
  } finally {
    cloudPay.refund = real
  }
  assert.strictEqual(doc('refunds', `${id}R01`).status, 'failed')
  assert.strictEqual(doc('refunds', `${id}R02`).parts[0].itemId, Q._id)
  assert.strictEqual(doc('refunds', `${id}R03`).parts[0].itemId, S._id)
  assert.strictEqual(doc('orders', id).refundedFee, 10000)
  assert.strictEqual(wechat.refundedTotal(id), 10000)
  assert.strictEqual(doc('orders', id).refundCount, 2) // 失敗的那次不算次數
  assert.strictEqual(doc('order_items', P._id).refundedQty || 0, 0) // 沒退成功的券不能結案
})

test('B1b 舊訂單沒有退款流水號：從已有退款記錄的最大編號接著編，不覆蓋', async () => {
  store.write('products', 'p3', { ...doc('products', 'p1'), name: '体验券' })
  const id = await buy('oA', [product('p1', 2), product('p3')])
  const it = itemsOf(id).find(i => i.productId === 'p1')
  must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }))
  must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }))
  // 模擬舊版程式留下的資料：沒有 refundSeq，refundCount 被錯誤地減回 1
  const o = doc('orders', id)
  delete o.refundSeq
  store.write('orders', id, { ...o, refundCount: 1 })
  const q = itemsOf(id).find(i => i.productId === 'p3')
  must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: q._id, qty: 1 }))
  assert.strictEqual(doc('refunds', `${id}R03`).parts[0].itemId, q._id)
  assert.strictEqual(doc('refunds', `${id}R02`).parts[0].itemId, it._id)
})

test('B2 前 20 筆退款一直結果不明，第 21 筆仍會被補做', async () => {
  for (let i = 0; i < 21; i++) {
    const oid = `O${i}`, rid = `${oid}R01`, iid = `I${i}`
    store.write('orders', oid, { userId: 'uA', status: 'active', itemIds: [iid], totalFee: 100, refundCount: 1, refundSeq: 1, createdAt: BASE })
    store.write('order_items', iid, { orderId: oid, kind: 'product', productId: 'p1', price: 100, qty: 1, refunding: rid, refundingFee: 100, refundingQty: 1, codeActive: true })
    store.write('refunds', rid, { orderId: oid, kind: 'items', amount: 100, parts: [{ itemId: iid, qty: 1, amount: 100 }], status: i < 20 ? 'unknown' : 'pending', at: BASE - 10 * MIN + i })
    wechat.orders[oid] = { totalFee: 100, state: 'SUCCESS' }
  }
  const real = cloudPay.refund
  try {
    cloudPay.refund = async p => {
      if (p.outTradeNo !== 'O20') throw new Error('persistent network error')
      return real(p)
    }
    for (let i = 0; i < 4; i++) {
      await runTimer()
      clock.now += MIN
    }
  } finally {
    cloudPay.refund = real
  }
  assert.strictEqual(doc('refunds', 'O20R01').status, 'success')
  assert.strictEqual(wechat.refundedTotal('O20'), 100)
  assert.strictEqual(doc('refunds', 'O0R01').status, 'unknown') // 舊的仍保留預留，沒有被隨便宣告失敗
  assert(doc('refunds', 'O0R01').nextRetryAt > 0)
})

test('B3 前 50 張過期券退款一直被拒，第 51 張仍會自動退款', async () => {
  for (let i = 0; i < 51; i++) {
    const oid = `O${i}`, iid = `I${i}`
    store.write('orders', oid, { userId: 'uA', status: 'active', itemIds: [iid], totalFee: 100, refundCount: 0, createdAt: BASE })
    store.write('order_items', iid, { orderId: oid, userId: 'uA', kind: 'product', productId: 'p1', price: 100, qty: 1, status: 'active', codeActive: true, fixedDate: true, activityDate: '2026-11-09' })
    wechat.orders[oid] = { totalFee: 100, state: 'SUCCESS' }
  }
  const real = cloudPay.refund
  try {
    cloudPay.refund = async p => {
      if (p.outTradeNo !== 'O50') return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'TRADE_OVERDUE' }
      return real(p)
    }
    for (let i = 0; i < 4; i++) {
      await runTimer()
      clock.now += 61 * MIN
    }
  } finally {
    cloudPay.refund = real
  }
  assert.strictEqual(doc('order_items', 'I50').expiredQty, 1)
  assert.strictEqual(doc('order_items', 'I50').codeActive, false)
  assert.strictEqual(wechat.refundedTotal('O50'), 100)
})

test('B4 商品頁「立即购买」遇到改價：頁面更新成新價，再按一次按新價下單', async () => {
  const attempts = []
  const api = {
    toast() {},
    async call(service, action, params) {
      const r = await call(booking, 'oA', { action, ...params })
      if (action === 'checkout') attempts.push({ expect: params.expectTotal, code: r.code || 'OK' })
      if (!r.ok) throw Object.assign(new Error(r.message), r)
      return r.data
    }
  }
  const wx = { showModal: o => o.success({ confirm: true }), showLoading() {}, hideLoading() {}, setStorageSync() {}, redirectTo() {}, navigateTo() {}, requestPayment: o => o.fail && o.fail({ errMsg: 'cancel' }) }
  const app = { userReady: Promise.resolve(), globalData: { user: { phone: '13800001111' } } }
  const ctxC = { module: { exports: {} }, console, wx, getApp: () => app, require: n => (n === './api' ? api : n === './cart' ? {} : n === './privacy' ? { ensure: async () => true } : { TPL_TIMEOUT_REFUND: '' }) }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/utils/checkout.js'), 'utf8'), ctxC)
  const page = loadPage('miniprogram/pages/product/index.js', { '/api': api, '/checkout': ctxC.module.exports, '/money': { formatFen: String }, '/cart': {} }, { wx, setTimeout })
  page.id = 'p1'
  await page.loadProduct()
  assert.strictEqual(page.data.p.price, 5000)
  store.write('products', 'p1', { ...doc('products', 'p1'), price: 9000 })
  await page.buyNow()
  assert.strictEqual(page.data.p.price, 9000) // 被擋下後頁面已顯示新價
  await page.buyNow()
  assert.deepStrictEqual(attempts.map(a => a.code), ['PRICE_CHANGED', 'OK'])
  assert.strictEqual(attempts[1].expect, 9000)
  const pending = all('orders').find(o => o.status === 'pending')
  assert(pending && pending.totalFee === 9000)
})

test('B5 訂場頁：點新日期後才發出的自動刷新，也查客人點的新日期', async () => {
  const pending = []
  const api = { call: (_s, _a, input) => new Promise(resolve => pending.push({ date: input.date, resolve })), toast() {} }
  const page = loadPage('miniprogram/pages/booking/index.js', { '/api': api, '/cart': { hasCourt: () => false }, '/money': { formatFen: String }, '/time': { syncServerTime() {}, dayTab: dayTabStub } })
  page.measure = () => {}
  page.data.date = '2026-11-11'
  const res = date => ({ date, days: [{ date }], serverNow: BASE, hours: [], courts: [], cells: [], banners: [] })
  // 順序一：先點日期，切換還沒回來時自動刷新
  const picked = page.load(false, '2026-11-12')
  const auto = page.load(false)
  assert.strictEqual(pending[1].date, '2026-11-12')
  pending[0].resolve(res(pending[0].date))
  pending[1].resolve(res(pending[1].date))
  await picked
  await auto
  assert.strictEqual(page.data.date, '2026-11-12')
  // 順序二：自動刷新先發，再點日期，回應倒序到達
  const auto2 = page.load(false)
  const picked2 = page.load(false, '2026-11-13')
  pending[3].resolve(res(pending[3].date))
  pending[2].resolve(res(pending[2].date))
  await picked2
  await auto2
  assert.strictEqual(page.data.date, '2026-11-13')
})

test('B6 待支付頁離開後：舊查單不再重試、不再跳轉；回來後可正常查單', async () => {
  const timers = new Map()
  const redirects = []
  let n = 0
  let calls = 0
  const api = { call: async () => { calls++; return { _id: 'O', status: calls === 1 ? 'pending' : 'active' } }, toast() {} }
  const page = loadPage('miniprogram/pages/order/pay/index.js',
    { '/api': api, '/checkout': {}, '/money': { formatFen: String }, '/time': { now: () => BASE, syncServerTime() {} } },
    { setTimeout: fn => (timers.set(++n, fn), n), clearTimeout: id => timers.delete(id), setInterval: () => 0, clearInterval() {}, wx: { redirectTo: r => redirects.push(r.url) } })
  page.orderId = 'O'
  page.load = () => {}
  page.onShow()
  page.check()
  await F.tick()
  assert.strictEqual(timers.size, 1) // 安排了 3 秒後重試
  page.onUnload()
  assert.strictEqual(timers.size, 0) // 離開時重試被取消
  assert.strictEqual(calls, 1)
  assert.strictEqual(redirects.length, 0)
  // 回到頁面重新查單，能正常跳轉
  page.onShow()
  page.check()
  await F.tick()
  assert.strictEqual(redirects.length, 1)
})

test('B6b 待支付頁：查單已發出、還沒回來時離開，回來的結果不跳轉', async () => {
  let resolveCall
  const redirects = []
  const api = { call: () => new Promise(r => (resolveCall = r)), toast() {} }
  const page = loadPage('miniprogram/pages/order/pay/index.js',
    { '/api': api, '/checkout': {}, '/money': { formatFen: String }, '/time': { now: () => BASE, syncServerTime() {} } },
    { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, wx: { redirectTo: r => redirects.push(r.url) } })
  page.orderId = 'O'
  page.load = () => {}
  page.onShow()
  page.check()
  page.onHide()
  resolveCall({ _id: 'O', status: 'active' })
  await F.tick()
  await F.tick()
  assert.strictEqual(redirects.length, 0)
})

test('B7 跨日才補做成功的退款，報表記在受理那天', async () => {
  clock.now = Date.UTC(2026, 10, 10, 15, 59) // 北京時間 11/10 23:59
  const id = await buy('oA', [product('p1')])
  const it = itemsOf(id)[0]
  const real = cloudPay.refund
  try {
    cloudPay.refund = async () => { throw new Error('offline before send') }
    must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }))
  } finally {
    cloudPay.refund = real
  }
  clock.now += 3 * MIN // 11/11 00:02 定時補做，微信才受理
  await runTimer()
  assert.strictEqual(doc('refunds', `${id}R01`).status, 'success')
  const d10 = must(await call(admin, 'oO', { action: 'report', mode: 'day', from: '2026-11-10', to: '2026-11-10' }))
  const d11 = must(await call(admin, 'oO', { action: 'report', mode: 'day', from: '2026-11-11', to: '2026-11-11' }))
  assert.strictEqual(d10.total.refund, 0)
  assert.strictEqual(d11.total.refund, 5000)
})

test('H8 下單滿 3 年但券最近才核銷：交易完成未滿 3 年，暫不匿名化；到期後才匿名化', async () => {
  const id = await buy('oA', [product('p1')])
  store.write('orders', id, { ...doc('orders', id), status: 'completed' })
  store.write('verify_logs', 'v1', { type: 'verify', orderId: id, userId: 'uA', phone: '13800001111', at: Date.UTC(2028, 0, 1), day: '2028-01-01' })
  clock.now = Date.UTC(2029, 10, 12, 19, 0, 0) // 下單約 3 年後的凌晨 3 點
  await runTimer()
  let o = doc('orders', id)
  assert(!o.anonymizedAt && o.openid) // 手機號另由「一年未訂場刪除手機號」規則處理，這裡看匿名化本身
  assert.strictEqual(o.retainUntil, Date.UTC(2028, 0, 1) + 3 * 365 * 24 * 3600e3)
  clock.now = Date.UTC(2031, 0, 2, 19, 0, 0) // 核銷 3 年後的凌晨 3 點
  await runTimer()
  o = doc('orders', id)
  assert(o.anonymizedAt && o.openid === '' && o.userId === '')
})

// ---------------- Codex 複查報告（2026-11-12，J1–J3）回歸測試 ----------------

const adminOrd = require(path.join(ROOT, 'cloudfunctions/admin/lib/orders.js'))
// 讓「某個事務」在提交時失敗：pred(事務返回值) 為真時拋錯
async function withTxFailure(pred, fn) {
  const db = F.db
  const real = db.runTransaction
  db.runTransaction = async (body, ...args) => real.call(db, async t => {
    const v = await body(t)
    if (pred(v)) throw new Error('database commit failed')
    return v
  }, ...args)
  try {
    return await fn()
  } finally {
    db.runTransaction = real
  }
}

test('J1 核銷記錄寫不進去時，券也不扣；同一操作編號重試只扣一次、只有一筆記錄', async () => {
  const id = await buy('oA', [product('p1', 2)])
  const it = itemsOf(id)[0]
  const ev = { action: 'verifyConfirm', itemId: it._id, qty: 1, reqId: 'req-abc-001' }
  const first = await withTxFailure(v => v && v.log, () => call(admin, 'oO', ev))
  assert.strictEqual(first.ok, false)
  assert.strictEqual(doc('order_items', it._id).verifiedQty || 0, 0) // 一起失敗
  assert.strictEqual(all('verify_logs').length, 0)
  const second = must(await call(admin, 'oO', ev)) // 恢復後重按
  assert.strictEqual(second.left, 1)
  const third = must(await call(admin, 'oO', ev)) // 回覆丟失後再按一次：認出已做過
  assert.strictEqual(third.repeat, true)
  assert.strictEqual(doc('order_items', it._id).verifiedQty, 1)
  const logs = all('verify_logs').filter(l => l.type === 'verify')
  assert.strictEqual(logs.length, 1)
  // 這一筆可以當天撤銷；撤銷重按也只撤銷一次
  must(await call(admin, 'oO', { action: 'verifyUndo', logId: logs[0]._id }))
  must(await call(admin, 'oO', { action: 'verifyUndo', logId: logs[0]._id }))
  assert.strictEqual(doc('order_items', it._id).verifiedQty, 0)
  assert.strictEqual(all('verify_logs').filter(l => l.type === 'undo').length, 1)
  // 正常的下一次核銷（新編號）照常扣
  must(await call(admin, 'oO', { ...ev, reqId: 'req-abc-002' }))
  assert.strictEqual(doc('order_items', it._id).verifiedQty, 1)
})

test('J1b 扣券和記錄已完成，只是更新訂單狀態失敗：回覆成功，不引導重複核銷', async () => {
  const id = await buy('oA', [product('p1', 1)])
  const it = itemsOf(id)[0]
  const real = adminOrd.refreshStatus
  adminOrd.refreshStatus = async () => { throw new Error('status update failed') }
  let r
  try {
    r = await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1, reqId: 'req-xyz-001' })
  } finally {
    adminOrd.refreshStatus = real
  }
  assert.strictEqual(r.ok, true)
  assert.strictEqual(doc('order_items', it._id).verifiedQty, 1)
  assert.strictEqual(all('verify_logs').length, 1)
  // 客人打開訂單時重新計算狀態
  const d = must(await call(booking, 'oA', { action: 'orderDetail', orderId: id }))
  assert.strictEqual(d.order.status, 'completed')
})

test('J2 退款處理中：卡片按張數顯示退款中，其餘券照常可用；訂單顯示退款处理中', async () => {
  const id = await buy('oA', [product('p1', 3)])
  const it = itemsOf(id)[0]
  wechat.loseNextRefundResponse = true // 微信已受理、回覆丟失
  const r = must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }))
  assert.strictEqual(r.processing, true)
  let d = must(await call(booking, 'oA', { action: 'orderDetail', orderId: id }))
  let v = d.items[0]
  assert.strictEqual(v.state, '未使用 2 · 退款中 1')
  assert.strictEqual(v.refundHint, '退款处理中，请稍候')
  assert.strictEqual(v.hasCode, true)
  assert.strictEqual(v.canRefund, false)
  assert.strictEqual(d.order.statusText, '待使用 · 退款处理中')
  const list = must(await call(booking, 'oA', { action: 'myOrders', tab: 'all' }))
  assert.strictEqual(list.list.find(o => o._id === id).statusText, '待使用 · 退款处理中')
  const ad = must(await call(admin, 'oO', { action: 'orderDetail', orderId: id }))
  assert.strictEqual(ad.items[0].state, '未使用 2 · 退款中 1')
  assert.strictEqual(ad.order.statusText, '待使用 · 退款处理中')
  // 定時任務確認退款成功後
  clock.now += 3 * MIN
  await runTimer()
  d = must(await call(booking, 'oA', { action: 'orderDetail', orderId: id }))
  v = d.items[0]
  assert.strictEqual(v.state, '未使用 2 · 已退款 1')
  assert.strictEqual(d.order.statusText, '待使用 · 部分退款')
  assert.strictEqual(v.canRefund, true)
})

test('J2b 退款處理中後被微信拒絕：卡片恢復可用、可退，不顯示已退款', async () => {
  const id = await buy('oA', [product('p1', 2)])
  const it = itemsOf(id)[0]
  const real = cloudPay.refund
  try {
    cloudPay.refund = async () => { throw new Error('timeout') }
    must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }))
  } finally {
    cloudPay.refund = real
  }
  wechat.rejectRefunds = true
  clock.now += 3 * MIN
  await runTimer()
  const d = must(await call(booking, 'oA', { action: 'orderDetail', orderId: id }))
  assert.strictEqual(d.items[0].state, '未使用 2')
  assert.strictEqual(d.items[0].canRefund, true)
  assert.strictEqual(d.order.statusText, '待使用')
})

test('J3 微信已受理但本地記帳一直失敗：第 21 筆仍輪得到；恢復後每筆只退一次、帳目一致', async () => {
  for (let n = 0; n < 21; n++) {
    const oid = `O${n}`, iid = `I${n}`, rid = `${oid}R01`
    store.write('orders', oid, { userId: 'uA', status: 'active', itemIds: [iid], totalFee: 100, refundCount: 1, refundSeq: 1, createdAt: BASE })
    store.write('order_items', iid, { orderId: oid, kind: 'product', productId: 'p1', qty: 1, price: 100, refunding: rid, refundingFee: 100, refundingQty: 1, codeActive: true })
    store.write('refunds', rid, { orderId: oid, kind: 'items', status: 'pending', amount: 100, parts: [{ itemId: iid, qty: 1, amount: 100 }], at: BASE - 10 * MIN + n })
    wechat.orders[oid] = { state: 'SUCCESS', totalFee: 100 }
  }
  const failing = v => v && v.refund && v.refund.orderId !== 'O20'
  await withTxFailure(failing, async () => {
    for (let n = 0; n < 4; n++) {
      await runTimer()
      clock.now += MIN
    }
  })
  assert.strictEqual(wechat.refundedTotal('O20'), 100)
  assert.strictEqual(doc('refunds', 'O20R01').status, 'success')
  assert.strictEqual(doc('refunds', 'O0R01').status, 'unknown') // 保留預留，不當失敗
  assert(doc('refunds', 'O0R01').nextRetryAt > 0)
  assert.strictEqual(doc('order_items', 'I0').refunding, 'O0R01')
  // 記帳恢復後
  for (let n = 0; n < 15; n++) {
    await runTimer()
    clock.now += MIN
  }
  for (let n = 0; n < 21; n++) {
    assert.strictEqual(doc('refunds', `O${n}R01`).status, 'success')
    assert.strictEqual(wechat.refundedTotal(`O${n}`), 100)
    assert.strictEqual(doc('orders', `O${n}`).refundedFee, 100)
    assert.strictEqual(doc('order_items', `I${n}`).refundedQty, 1)
  }
})

// ---------------- Codex 全項目審查（2026-11-12，F1–F10）回歸測試 ----------------

const staff = F.loadFn('staff')
const initdb = F.loadFn('initdb')
const bookingUtil = require(path.join(ROOT, 'cloudfunctions/booking/lib/util.js'))
// 讓「下一次事務開始前」先做 fn（用來模擬兩件事交錯）
function beforeNextTx(fn) {
  const db = F.db
  const real = db.runTransaction
  let done = false
  db.runTransaction = async (body, ...args) => {
    if (!done) {
      done = true
      db.runTransaction = real
      await fn()
    }
    return real.call(db, body, ...args)
  }
  return () => (db.runTransaction = real)
}

test('F1 訂單號撞號：第二位客人自動換新號，第一位的訂單、卡片、場地都完整', async () => {
  const a = must(await checkout('oA', [court(1, 19)]))
  const real = bookingUtil.newId
  let first = true
  bookingUtil.newId = (prefix, n) => {
    if (prefix === 'FX' && first) {
      first = false
      return a.orderId // 強制撞上第一位客人的訂單號
    }
    return real(prefix, n)
  }
  let b
  try {
    b = must(await checkout('oB', [court(2, 19)]))
  } finally {
    bookingUtil.newId = real
  }
  assert.notStrictEqual(b.orderId, a.orderId)
  assert.strictEqual(doc('orders', a.orderId).userId, 'uA')
  assert.strictEqual(doc('orders', b.orderId).userId, 'uB')
  assert.strictEqual(itemsOf(a.orderId).length, 1)
  assert.strictEqual(itemsOf(a.orderId)[0].court, 1)
  assert.strictEqual(doc('slot_locks', `${D}_1_19`).orderId, a.orderId)
  assert.strictEqual(doc('slot_locks', `${D}_2_19`).orderId, b.orderId)
})

test('F3 設休息日與下單交錯（休息日先存好）：下單被擋，沒有已付款場次落在休息日', async () => {
  const restore = beforeNextTx(async () => {
    must(await call(admin, 'oO', { action: 'saveSpecial', date: D, closed: true }))
  })
  let r
  try {
    r = await checkout('oA', [court(3, 19)])
  } finally {
    restore()
  }
  assert.strictEqual(r.ok, false)
  assert.strictEqual(doc('slot_locks', `${D}_3_19`), null)
  assert(all('business_hours').some(h => h.type === 'special' && h.date === D && h.closed))
})

test('F3b 設休息日存好後、查訂單前有人下單：下單失敗，休息日照常生效', async () => {
  // 讓 saveSpecial 的第一個事務（存新設定）完成後，馬上有客人嘗試下單
  const db = F.db
  const real = db.runTransaction
  let attempt = null
  db.runTransaction = async (body, ...args) => {
    const v = await real.call(db, body, ...args)
    if (!attempt) {
      db.runTransaction = real
      attempt = await checkout('oA', [court(3, 19)])
    }
    return v
  }
  let r
  try {
    r = await call(admin, 'oO', { action: 'saveSpecial', date: D, closed: true })
  } finally {
    db.runTransaction = real
  }
  assert.strictEqual(attempt.ok, false)
  assert.strictEqual(r.ok, true)
  assert.strictEqual(all('orders').filter(o => o.status === 'active' || o.status === 'pending').length, 0)
})

test('F3c 已有訂單時設休息日：還原設定並提示，場次照常', async () => {
  const id = await buy('oA', [court(4, 19)])
  const r = await call(admin, 'oO', { action: 'saveSpecial', date: D, closed: true })
  assert.strictEqual(r.ok, false)
  assert.strictEqual(r.code, 'HAS_ORDERS')
  assert(!all('business_hours').some(h => h.type === 'special' && h.date === D))
  assert.strictEqual(doc('orders', id).status, 'active')
  // 還原後客人照常能訂這天的其他場
  must(await checkout('oB', [court(5, 19)]))
})

test('F3d 改常用營業時間與下單：改完後下單看到新時間；有訂單在外就還原', async () => {
  const id = await buy('oA', [court(1, 21)])
  const r = await call(admin, 'oO', { action: 'saveDailyHours', open: 9, close: 21 })
  assert.strictEqual(r.code, 'HAS_ORDERS')
  assert.strictEqual(doc('orders', id).status, 'active')
  must(await checkout('oB', [court(2, 21)])) // 還原後 21 點仍可訂
})

test('F2 兩人同時用老闆預設手機號綁定：只有一位老闆，設定與角色一致', async () => {
  store.write('settings', 'owner', { ownerId: 'uO', presetPhone: '13800000000' })
  store.write('users', 'uP', { openid: 'oP', role: 'customer', phone: '' })
  store.write('users', 'uQ', { openid: 'oQ', role: 'customer', phone: '' })
  const rs = await Promise.all([call(user, 'oP', { action: 'bindPhone', code: 'a' }), call(user, 'oQ', { action: 'bindPhone', code: 'b' })])
  rs.forEach(must)
  const owners = all('users').filter(x => x.role === 'owner')
  assert.strictEqual(owners.length, 1)
  assert.strictEqual(doc('settings', 'owner').ownerId, owners[0]._id)
  assert.strictEqual(doc('settings', 'owner').presetPhone, '')
  assert(['uP', 'uQ'].includes(owners[0]._id))
})

test('F10 新客人同時點兩次「同意」：只有一個帳號', async () => {
  const rs = await Promise.all([
    call(user, 'oNew', { action: 'agreePrivacy', version: 'v' }),
    call(user, 'oNew', { action: 'agreePrivacy', version: 'v' }),
    call(user, 'oNew', { action: 'agreePrivacy', version: 'v' })
  ])
  rs.forEach(must)
  const list = all('users').filter(x => x.openid === 'oNew')
  assert.strictEqual(list.length, 1)
  assert(/^U[0-9a-f]{24}$/.test(list[0]._id))
  assert.strictEqual(list[0].agreedPrivacyVersion, 'v')
})

test('F10b initdb 合併重複帳號：訂單和角色接到保留帳號，重複帳號標記不刪除；進度完成後清除', async () => {
  store.write('users', 'uD1', { openid: 'oDup', role: 'customer', phone: '', createdAt: 1 })
  store.write('users', 'uD2', { openid: 'oDup', role: 'staff', phone: '13700000000', createdAt: 2 })
  store.write('orders', 'OD1', { userId: 'uD1', status: 'completed', itemIds: ['OD1_1'], totalFee: 100, createdAt: BASE })
  store.write('order_items', 'OD1_1', { orderId: 'OD1', userId: 'uD1', kind: 'product', productId: 'p1', price: 100, qty: 1, code: '', codeActive: false })
  const r = await call(initdb, '', {})
  assert.strictEqual(r.migration.done, true)
  assert.deepStrictEqual(r.migration.usersMerged, [{ from: 'uD1', into: 'uD2' }])
  assert.strictEqual(doc('orders', 'OD1').userId, 'uD2')
  assert.strictEqual(doc('order_items', 'OD1_1').userId, 'uD2')
  assert.strictEqual(doc('users', 'uD1').mergedInto, 'uD2')
  assert.strictEqual(all('users').filter(x => x.openid === 'oDup').length, 1)
  assert.strictEqual(doc('settings', 'initdb_progress'), null)
  const again = await call(initdb, '', {}) // 再執行一次不會重複修改
  assert.deepStrictEqual(again.migration.usersMerged, [])
})

test('F4 刪除商品時剛好有人買了（L4：買過也可刪）：刪除成功，剛賣出的訂單和券照常可用', async () => {
  store.write('products', 'p3', { ...doc('products', 'p1'), name: '新品' })
  // 刪除事務讀到商品、還沒提交時，客人完成購買：刪除要重來，重來時照常刪除
  const db = F.db
  const real = db.runTransaction
  let bought = null
  let started = false
  db.runTransaction = (body, ...args) => real.call(db, async t => {
    const v = await body(t)
    if (!started) {
      started = true
      db.runTransaction = real // 客人的下單用正常事務
      bought = await buy('oA', [product('p3', 2)])
    }
    return v
  }, ...args)
  let del
  try {
    del = await call(admin, 'oO', { action: 'productDelete', id: 'p3' })
  } finally {
    db.runTransaction = real
  }
  assert.strictEqual(del.ok, true)
  assert.strictEqual(doc('products', 'p3'), null)
  assert(bought && doc('orders', bought).status === 'active')
  const it = itemsOf(bought)[0]
  assert.strictEqual(it.codeActive, true)
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1, reqId: 'req-del-0001' }))
})

test('F4a 刪除先完成，同時進行的下單整單失敗', async () => {
  store.write('products', 'p3', { ...doc('products', 'p1'), name: '新品' })
  const restore = beforeNextTx(async () => must(await call(admin, 'oO', { action: 'productDelete', id: 'p3' })))
  let r
  try {
    r = await checkout('oA', [product('p3'), court(1, 19)])
  } finally {
    restore()
  }
  assert.strictEqual(r.ok, false)
  assert.strictEqual(doc('slot_locks', `${D}_1_19`), null)
})

test('L4 刪除有人買過的商品：核銷、客人退款、管理端退款都照常，金額正確', async () => {
  const id = await buy('oA', [product('p1', 4)])
  const it = itemsOf(id)[0]
  must(await call(admin, 'oO', { action: 'productDelete', id: 'p1' }))
  assert.strictEqual(doc('products', 'p1'), null)
  mustFail(await checkout('oB', [product('p1')]))
  mustFail(await call(booking, 'oB', { action: 'product', id: 'p1' }))
  // 已買的券
  const look = must(await call(admin, 'oO', { action: 'verifyLookup', code: it.code }))
  assert.strictEqual(look.available, 4)
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1, reqId: 'req-l4-0001' }))
  const d = must(await call(booking, 'oA', { action: 'orderDetail', orderId: id }))
  assert.strictEqual(d.items[0].canRefund, true)
  must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }))
  must(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: it._id, qty: 1, amount: it.price }] }))
  const after = doc('order_items', it._id)
  assert.strictEqual(after.verifiedQty, 1)
  assert.strictEqual(after.refundedQty, 2)
  assert.strictEqual(wechat.refundedTotal(id), 2 * it.price)
  assert.strictEqual(doc('orders', id).refundedFee, 2 * it.price)
  assert.strictEqual(doc('products', 'p1'), null) // 退款不會把已刪除的商品「加回」
})

test('L4b 刪除有人買過的固定日期活動：過期照常自動退款', async () => {
  const id = await buy('oA', [product('p2', 2)])
  must(await call(admin, 'oO', { action: 'productDelete', id: 'p2' }))
  clock.now = Date.UTC(2026, 10, 12, 2, 0, 0)
  await runTimer()
  assert.strictEqual(itemsOf(id)[0].expiredQty, 2)
  assert.strictEqual(wechat.refundedTotal(id), 2 * 8800)
})

test('F4b 買過的商品下架後：客人看不到、不能買；已買的券照常可核銷、可退款', async () => {
  const id = await buy('oA', [product('p1', 3)])
  const it = itemsOf(id)[0]
  must(await call(admin, 'oO', { action: 'productToggle', id: 'p1', onShelf: false }))
  mustFail(await checkout('oB', [product('p1')]))
  const shelf = must(await call(booking, 'oB', { action: 'products' }))
  assert(!shelf.some(p => p._id === 'p1'))
  // 核銷
  must(await call(admin, 'oO', { action: 'verifyLookup', code: it.code }))
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1, reqId: 'req-off-0001' }))
  // 客人自己退一張
  const d = must(await call(booking, 'oA', { action: 'orderDetail', orderId: id }))
  assert.strictEqual(d.items[0].canRefund, true)
  must(await call(booking, 'oA', { action: 'refund', orderId: id, itemId: it._id, qty: 1 }))
  // 管理端退一張
  must(await call(admin, 'oO', { action: 'refund', orderId: id, parts: [{ itemId: it._id, qty: 1, amount: it.price }] }))
  const after = doc('order_items', it._id)
  assert.strictEqual(after.verifiedQty, 1)
  assert.strictEqual(after.refundedQty, 2)
  assert.strictEqual(wechat.refundedTotal(id), 2 * it.price)
})

test('F4c 固定日期活動下架後過期：已買未用的券照常自動退款', async () => {
  const id = await buy('oA', [product('p2', 2)])
  must(await call(admin, 'oO', { action: 'productToggle', id: 'p2', onShelf: false }))
  clock.now = Date.UTC(2026, 10, 12, 2, 0, 0)
  await runTimer()
  assert.strictEqual(itemsOf(id)[0].expiredQty, 2)
  assert.strictEqual(wechat.refundedTotal(id), 2 * 8800)
})

test('F5 同時保存兩筆重疊的單日價格：只有一筆成功，另一筆提示衝突', async () => {
  const rule = { dates: [D], startHour: 19, endHour: 20, courts: [1], price: 7000 }
  const rs = await Promise.all([call(admin, 'oO', { action: 'saveDaily', rule }), call(admin, 'oO', { action: 'saveDaily', rule: { ...rule, price: 9000 } })])
  assert.strictEqual(rs.filter(r => r.ok).length, 1)
  assert.strictEqual(rs.find(r => !r.ok).code, 'CONFLICT')
  assert.strictEqual(all('prices').filter(p => p.type === 'daily').length, 1)
})

test('F6 新員工第一次掃邀請碼：同意協議後自動綁定；不同意不會用掉邀請碼', async () => {
  store.write('invites', 'CODE1', { type: 'staff', used: false, expiresAt: BASE + 10 * MIN })
  const api = {
    toast() {},
    async call(svc, action, params) {
      const r = await call(svc === 'staff' ? staff : user, 'oStaff', { action, ...params })
      if (!r.ok) throw new Error(r.message)
      return r.data
    }
  }
  const app = {
    globalData: {},
    userReady: api.call('user', 'login'),
    refreshUser: () => api.call('user', 'login').then(u => (app.globalData.user = u))
  }
  const page = loadPage('miniprogram/pages/bind/index.js', { '/api': api }, { getApp: () => app, wx: {} })
  page.onLoad({ scene: 'CODE1' })
  await app.userReady
  await F.tick()
  assert.strictEqual(page.data.status, 'wait')
  assert.strictEqual(doc('invites', 'CODE1').used, false) // 還沒同意：邀請碼沒被用掉
  must(await call(user, 'oStaff', { action: 'agreePrivacy', version: 'v' }))
  await page.onAgreed()
  for (let i = 0; i < 10; i++) await F.tick()
  assert.strictEqual(page.data.status, 'ok')
  assert.strictEqual(doc('invites', 'CODE1').used, true)
  assert.strictEqual(all('users').find(x => x.openid === 'oStaff').role, 'staff')
})

test('F7 我的订单：舊分頁的結果晚到，不會蓋掉新分頁', async () => {
  const qs = []
  const api = { toast() {}, call: (_s, _a, p) => new Promise(r => qs.push({ tab: p.tab, r })) }
  const page = loadPage('miniprogram/pages/order/list/index.js', {
    '/api': api, '/cards': { split: () => [], linesOf: () => [] }, '/money': { formatFen: String },
    '/time': { syncServerTime() {}, formatBeijing: String, now: () => BASE }
  })
  page.tick = () => {}
  const old = page.load(true)
  page.switchTab({ currentTarget: { dataset: { key: 'refund' } } })
  qs[1].r({ list: [{ _id: 'refund', status: 'refunded' }], more: false })
  await F.tick()
  qs[0].r({ list: [{ _id: 'unpaid', status: 'pending' }], more: false })
  await old
  await F.tick()
  assert.strictEqual(page.data.tab, 'refund')
  assert.deepStrictEqual(page.data.list.map(o => o._id), ['refund'])
})

test('F8 付了舊訂單（×1）後，購物車只扣 1，後來加的 2 張保留', async () => {
  let data = [{ type: 'product', productId: 'p1', qty: 3 }, { type: 'court', date: D, court: 1, hour: 19 }]
  const ctx = { module: { exports: {} }, wx: { getStorageSync: () => data, setStorageSync: (_k, v) => (data = v) }, require: () => ({}) }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/utils/cart.js'), 'utf8'), ctx)
  ctx.module.exports.removeBought([{ type: 'product', productId: 'p1', qty: 1 }, { type: 'court', date: D, court: 1, hour: 19 }])
  assert.strictEqual(JSON.stringify(data), JSON.stringify([{ type: 'product', productId: 'p1', qty: 2 }]))
})

test('F9 橫幅按「同一時刻」計算上限：不同日子的限時橫幅可超過 5 張；同時段第 6 張被拒；同時上架不能突破', async () => {
  const banner = (day, extra = {}) => ({ image: 'cloud://b', mode: 'timed', enabled: true, startDate: `2026-11-${day}`, startTime: '10:00', endDate: `2026-11-${day}`, endTime: '11:00', ...extra })
  for (let i = 0; i < 6; i++) must(await call(admin, 'oO', { action: 'bannerSave', banner: banner(11 + i) }))
  // 11 日同一時段再加 4 張（共 5 張），第 6 張被拒
  for (let i = 0; i < 4; i++) must(await call(admin, 'oO', { action: 'bannerSave', banner: banner(11) }))
  mustFail(await call(admin, 'oO', { action: 'bannerSave', banner: banner(11) }), /5 张/)
  // 長期橫幅會和 11 日那 5 張重疊，也被拒
  mustFail(await call(admin, 'oO', { action: 'bannerSave', banner: { image: 'cloud://b', mode: 'long', enabled: true } }), /5 张/)
  // 12 日只有 1 張：同時上架 5 張，最多只能再成功 4 張
  const rs = await Promise.all([0, 1, 2, 3, 4].map(() => call(admin, 'oO', { action: 'bannerSave', banner: banner(12) })))
  assert.strictEqual(rs.filter(r => r.ok).length, 4)
})

test('initdb 在沒有資料要整理時也能順利完成（不存空記錄）；中途超時後可接著做', async () => {
  store.reset() // 全新、空的資料庫
  let r = await call(initdb, '', {})
  assert.strictEqual(r.ok, true)
  assert.strictEqual(r.migration.done, true)
  assert.strictEqual(doc('settings', 'initdb_progress'), null)
  // 有一點舊資料、且這次執行時間不夠：返回 done:false，進度存下，再執行一次就完成
  seed()
  store.write('orders', 'OLD1', { userId: 'uA', status: 'completed', totalFee: 100, createdAt: BASE })
  store.write('order_items', 'OLD1_1', { orderId: 'OLD1', userId: 'uA', kind: 'product', productId: 'p1', price: 100, qty: 1, code: '' })
  // 模擬執行到一半時間用完：處理第一張訂單時把時鐘往後撥 2 分鐘（超過 50 秒的執行預算）
  const db = F.db
  const realColl = db.collection
  db.collection = name => {
    const c = realColl.call(db, name)
    if (name === 'order_items') {
      const where = c.where.bind(c)
      c.where = cond => {
        if (cond && cond.orderId === 'OLD1') clock.now += 2 * MIN
        return where(cond)
      }
    }
    return c
  }
  try {
    r = await call(initdb, '', {})
  } finally {
    db.collection = realColl
  }
  assert.strictEqual(r.migration.done, false)
  assert(doc('settings', 'initdb_progress'))
  r = await call(initdb, '', {})
  assert.strictEqual(r.migration.done, true)
  assert.deepStrictEqual(doc('orders', 'OLD1').itemIds, ['OLD1_1'])
  assert.strictEqual(doc('settings', 'initdb_progress'), null)
})

// ---------------- 送審前合規（2026-11-14，L1、L2）回歸測試 ----------------

// 在沙盒裡載入小程序的協議彈窗元件和 utils/privacy，共用同一個假的 wx 和 app
function loadPrivacy({ apiCall } = {}) {
  const storage = {}
  const toasts = []
  const app = { globalData: { user: null, privacyDeclined: false }, refreshUser: async () => ({ _id: 'u1', phone: '' }) }
  const wx = {
    getStorageSync: k => storage[k],
    setStorageSync: (k, v) => (storage[k] = v),
    showToast: o => toasts.push(o.title),
    navigateTo() {}
  }
  const api = { call: apiCall || (async () => true), toast: m => toasts.push(m) }
  const config = { PRIVACY_VERSION: 'V1' }
  const pctx = { module: { exports: {} }, wx, require: n => (n.endsWith('/config') ? config : {}) }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/utils/privacy.js'), 'utf8'), pctx)
  const privacy = pctx.module.exports
  let def
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/components/privacy-modal/index.js'), 'utf8'), {
    Component: d => (def = d), wx, getApp: () => app, console,
    require: n => (n.endsWith('/api') ? api : n.endsWith('/config') ? config : n.endsWith('/share') ? SHARE_STUB : privacy)
  })
  const events = []
  const comp = { data: JSON.parse(JSON.stringify(def.data)), ...def.methods }
  comp.setData = patch => Object.assign(comp.data, patch)
  comp.triggerEvent = name => events.push(name)
  const attach = () => def.lifetimes.attached.call(comp)
  return { comp, attach, privacy, storage, toasts, app, events, page: { selectComponent: id => (id === '#privacy' ? comp : null) } }
}

test('L1 首次打開自動彈出；點「不同意」只關閉，照常瀏覽，本次不再自動彈出', async () => {
  const t = loadPrivacy()
  t.attach()
  assert.strictEqual(t.comp.data.show, true)
  t.comp.onDisagree()
  assert.strictEqual(t.comp.data.show, false)
  assert.strictEqual(t.app.globalData.privacyDeclined, true)
  // 換到別的頁面：不再自動彈出
  const again = loadPrivacy()
  again.app.globalData.privacyDeclined = true
  again.attach()
  assert.strictEqual(again.comp.data.show, false)
})

test('L1b 需要帳號的操作才再彈出：不同意返回 false；同意後返回 true，且記下版本', async () => {
  const t = loadPrivacy()
  t.app.globalData.privacyDeclined = true
  let p = t.privacy.ensure(t.page)
  assert.strictEqual(t.comp.data.show, true)
  t.comp.onDisagree()
  assert.strictEqual(await p, false)
  p = t.privacy.ensure(t.page)
  t.comp.toggle()
  t.comp.onAgree()
  assert.strictEqual(await p, true)
  assert.strictEqual(t.storage.privacyAgreedVersion, 'V1')
  assert.strictEqual(t.privacy.agreed(), true)
  assert.strictEqual(await t.privacy.ensure(t.page), true) // 已同意：不再彈出
  assert(t.events.includes('agreed'))
})

test('L1c 沒勾選就按同意：不放行；伺服器記錄失敗：不算同意', async () => {
  let fail = true
  const t = loadPrivacy({ apiCall: async () => { if (fail) throw new Error('net'); return true } })
  const p = t.privacy.ensure(t.page)
  t.comp.onAgree() // 沒勾選
  assert.strictEqual(t.comp.data.show, true)
  t.comp.toggle()
  t.comp.onAgree() // 伺服器失敗
  for (let i = 0; i < 5; i++) await F.tick()
  assert.strictEqual(t.comp.data.show, true)
  assert.strictEqual(t.privacy.agreed(), false)
  fail = false
  t.comp.onAgree()
  assert.strictEqual(await p, true)
})

test('L2 同意後不自動索取手機號（彈窗直接關閉，沒有手機號步驟）', async () => {
  const t = loadPrivacy()
  t.attach()
  t.comp.toggle()
  t.comp.onAgree()
  for (let i = 0; i < 5; i++) await F.tick()
  assert.strictEqual(t.comp.data.show, false)
  assert(!('step' in t.comp.data))
  assert(!fs.readFileSync(path.join(ROOT, 'miniprogram/components/privacy-modal/index.wxml'), 'utf8').includes('getPhoneNumber'))
})

test('L1d 未同意協議時下單：先彈同意畫面，不同意就不建立訂單', async () => {
  const t = loadPrivacy()
  let calls = 0
  const api = { toast() {}, call: async () => { calls++; return {} } }
  const ctx = {
    module: { exports: {} }, console, wx: { showModal: o => o.success({ confirm: true }), showLoading() {}, hideLoading() {} },
    getApp: () => ({ userReady: Promise.resolve(), globalData: { user: { phone: '1' } } }),
    require: n => (n === './api' ? api : n === './privacy' ? t.privacy : n === './cart' ? {} : { TPL_TIMEOUT_REFUND: '' })
  }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/utils/checkout.js'), 'utf8'), ctx)
  const p = ctx.module.exports.start(t.page, [product('p1')], {})
  t.comp.onDisagree()
  const r = await p
  assert.strictEqual(r.ok, false)
  assert.strictEqual(calls, 0)
})

test('L5 時間選擇 24 小時制：兩列 00–23、00–59；選 13:30 輸出 13:30；不再使用 mode="time"', async () => {
  let def
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/components/time-picker/index.js'), 'utf8'), { Component: d => (def = d) })
  const comp = { data: JSON.parse(JSON.stringify(def.data)), ...def.methods }
  comp.setData = patch => Object.assign(comp.data, patch)
  const events = []
  comp.triggerEvent = (name, detail) => events.push({ name, detail })
  const [hours, minutes] = comp.data.range
  assert.strictEqual(hours.length, 24)
  assert.strictEqual(hours[0], '00')
  assert.strictEqual(hours[23], '23')
  assert.strictEqual(minutes.length, 60)
  assert.strictEqual(minutes[59], '59')
  def.observers.value.call(comp, '21:05')
  assert.deepStrictEqual([...comp.data.index], [21, 5])
  def.observers.value.call(comp, '') // 沒有值時停在 00:00
  assert.deepStrictEqual([...comp.data.index], [0, 0])
  comp.onChange({ detail: { value: [13, 30] } })
  assert.strictEqual(events[0].name, 'change')
  assert.strictEqual(events[0].detail.value, '13:30')
  comp.onChange({ detail: { value: [0, 0] } })
  assert.strictEqual(events[1].detail.value, '00:00')
  // 全項目不再使用跟隨手機設置的 picker mode="time"
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(x => (x.isDirectory() ? walk(path.join(d, x.name)) : [path.join(d, x.name)]))
  const offenders = walk(path.join(ROOT, 'miniprogram')).filter(f => f.endsWith('.wxml') && fs.readFileSync(f, 'utf8').includes('mode="time"'))
  assert.deepStrictEqual(offenders, [])
})

// 北京時間的日期和「時:分」（測試時鐘 + offset 毫秒）
function bj(offset) {
  const d = new Date(clock.now + offset + 8 * 3600e3)
  const p2 = n => String(n).padStart(2, '0')
  return { date: `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`, time: `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}` }
}

test('L6 限時橫幅不能選已過去的時間；編輯已開始的橫幅只延長結束時間可以保存', async () => {
  const banner = (s, e) => ({ image: 'cloud://b', mode: 'timed', enabled: true, startDate: s.date, startTime: s.time, endDate: e.date, endTime: e.time })
  // 開始時間在 1 小時前
  mustFail(await call(admin, 'oO', { action: 'bannerSave', banner: banner(bj(-3600e3), bj(3600e3)) }), /开始时间不能早于现在/)
  // 結束時間已過
  mustFail(await call(admin, 'oO', { action: 'bannerSave', banner: banner(bj(-7200e3), bj(-3600e3)) }), /结束时间已过/)
  // 開始時間就是現在這一分鐘：可以
  must(await call(admin, 'oO', { action: 'bannerSave', banner: banner(bj(0), bj(3600e3)) }))
  // 一張 10 分鐘後開始的橫幅，過了 1 小時（已開始），只延長結束時間：可以保存
  must(await call(admin, 'oO', { action: 'bannerSave', banner: banner(bj(10 * 60e3), bj(2 * 3600e3)) }))
  const saved = all('banners').find(x => x.startAt === Math.floor((clock.now + 10 * 60e3) / 60000) * 60000)
  assert(saved)
  clock.now += 3600e3
  const start = bj(10 * 60e3 - 3600e3)
  must(await call(admin, 'oO', { action: 'bannerSave', banner: { ...banner(start, bj(5 * 3600e3)), _id: saved._id } }))
  // 但把開始時間改成另一個過去的時間：不行
  mustFail(await call(admin, 'oO', { action: 'bannerSave', banner: { ...banner(bj(-30 * 60e3), bj(5 * 3600e3)), _id: saved._id } }), /开始时间不能早于现在/)
})

test('L6b 橫幅跳轉到訂場頁的日期不能早於今天', async () => {
  const b = { image: 'cloud://b', mode: 'long', enabled: true, target: { type: 'booking', date: bj(-24 * 3600e3).date } }
  mustFail(await call(admin, 'oO', { action: 'bannerSave', banner: b }), /不能早于今天/)
  must(await call(admin, 'oO', { action: 'bannerSave', banner: { ...b, target: { type: 'booking', date: bj(0).date } } }))
})

test('L6c 固定日期活動開始時間不能早於現在；編輯已開始的活動不改開始時間可以保存', async () => {
  const prod = t => ({ name: '晚场活动', price: 5000, stock: 10, images: ['cloud://p'], fixedDate: true, onShelf: true, activityDate: t.date, activityStartTime: t.time })
  mustFail(await call(admin, 'oO', { action: 'productSave', product: prod(bj(-3600e3)) }), /不能早于现在/)
  const r = must(await call(admin, 'oO', { action: 'productSave', product: prod(bj(30 * 60e3)) }))
  clock.now += 3600e3 // 活動已開始
  const p = doc('products', r._id)
  must(await call(admin, 'oO', { action: 'productSave', product: { ...prod(bj(30 * 60e3 - 3600e3)), _id: r._id, name: '晚场活动（改名）', stockFrom: p.stock } }))
  assert.strictEqual(doc('products', r._id).name, '晚场活动（改名）')
  mustFail(await call(admin, 'oO', { action: 'productSave', product: { ...prod(bj(-10 * 60e3)), _id: r._id, stockFrom: p.stock } }), /不能早于现在/)
})

test('L7 商品圖顯示框一律 4:3：編輯頁小圖、商品列表縮圖、活動頁卡片、詳情頁大圖', async () => {
  const css = f => fs.readFileSync(path.join(ROOT, 'miniprogram', f), 'utf8')
  const size = (text, sel) => {
    const m = new RegExp(sel.replace('.', '\\.') + '[^{]*\\{([^}]*)\\}').exec(text)
    assert(m, `找不到 ${sel}`)
    const w = /width:\s*(\d+)rpx/.exec(m[1])
    const h = /height:\s*(\d+)rpx/.exec(m[1])
    return { w: w ? +w[1] : null, h: +h[1] }
  }
  const ratio = (w, h) => Math.abs(w / h - 4 / 3) < 0.01
  const edit = size(css('pages/admin/product-edit/index.wxss'), '.img, .img-add')
  assert(ratio(edit.w, edit.h), `編輯頁小圖 ${edit.w}×${edit.h} 不是 4:3`)
  const thumb = size(css('pages/admin/products/index.wxss'), '.thumb')
  assert(ratio(thumb.w, thumb.h), `商品列表縮圖 ${thumb.w}×${thumb.h} 不是 4:3`)
  const card = size(css('pages/activity/index.wxss'), '.pimg')
  assert(ratio(750 - 64 - 2, card.h), `活動頁卡片圖高 ${card.h} 不是 4:3`)
  const gallery = size(css('pages/product/index.wxss'), '.gimg')
  assert(ratio(750, gallery.h), `詳情頁大圖高 ${gallery.h} 不是 4:3`)
})

test('C7 常用價格分時段：時段價優先於預設價，單日價格仍最優先；時段重疊不能保存', async () => {
  // D = 2026-11-11 是周三（平日）；預設平日 ¥65，9–17 點 ¥50，17–23 點 ¥80
  must(await call(admin, 'oO', { action: 'saveRegular', weekday: 6500, weekend: 10000, slots: [
    { startHour: 9, endHour: 17, weekday: 5000, weekend: 7000 },
    { startHour: 17, endHour: 23, weekday: 8000, weekend: 12000 }
  ] }))
  const priceAt = async (date, hour, court = 1) => {
    const r = must(await call(booking, 'oA', { action: 'schedule', date }))
    const row = r.hours.findIndex(h => h.hour === hour)
    return r.cells[row][r.courts.indexOf(court)].p
  }
  assert.strictEqual(await priceAt(D, 9), 5000)
  assert.strictEqual(await priceAt(D, 16), 5000)
  assert.strictEqual(await priceAt(D, 17), 8000)
  assert.strictEqual(await priceAt('2026-11-14', 10), 7000) // 周六用周末價
  // 單日價格最優先
  must(await call(admin, 'oO', { action: 'saveDaily', rule: { dates: [D], startHour: 17, endHour: 18, courts: [1], price: 12000 } }))
  assert.strictEqual(await priceAt(D, 17), 12000)
  assert.strictEqual(await priceAt(D, 17, 2), 8000)
  // 沒寫到的時段用預設價
  must(await call(admin, 'oO', { action: 'saveRegular', weekday: 6500, weekend: 10000, slots: [{ startHour: 9, endHour: 12, weekday: 5000, weekend: 7000 }] }))
  assert.strictEqual(await priceAt(D, 13, 3), 6500)
  // 重疊、時間顛倒、沒填價格都不能保存
  mustFail(await call(admin, 'oO', { action: 'saveRegular', weekday: 6500, weekend: 10000, slots: [
    { startHour: 9, endHour: 13, weekday: 5000, weekend: 7000 }, { startHour: 12, endHour: 15, weekday: 5000, weekend: 7000 }] }), /重叠/)
  mustFail(await call(admin, 'oO', { action: 'saveRegular', weekday: 6500, weekend: 10000, slots: [{ startHour: 15, endHour: 12, weekday: 5000, weekend: 7000 }] }), /开始时间/)
  mustFail(await call(admin, 'oO', { action: 'saveRegular', weekday: 6500, weekend: 10000, slots: [{ startHour: 9, endHour: 12, weekday: 0, weekend: 7000 }] }), /平日价和周末价/)
  // 沒有 slots 的舊資料照舊
  must(await call(admin, 'oO', { action: 'saveRegular', weekday: 6500, weekend: 10000 }))
  assert.strictEqual(await priceAt(D, 9, 5), 6500)
})

// ---------------- 訂場頁、活動頁改版與分享（2026-11-17，M1–M7） ----------------

function loadUtil(file, mods = {}) {
  const ctx = { module: { exports: {} }, console, wx: mods.wx || {}, require: n => {
    for (const [k, v] of Object.entries(mods)) if (n.endsWith(k)) return v
    return {}
  } }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram', file), 'utf8'), ctx)
  return ctx.module.exports
}

test('M1 訂場頁：可訂格子綠框綠字、已選藍色實心；日期兩行（今天／明天／周幾）；有圖例', async () => {
  const css = fs.readFileSync(path.join(ROOT, 'miniprogram/components/court-grid/index.wxss'), 'utf8')
  const cell = /\n\.cell \{([^}]*)\}/.exec(css)[1]
  assert(/border:\s*\d+rpx solid #4E8C17/.test(cell) && /color:\s*#4E8C17/.test(cell), '可訂格子要綠框綠字')
  assert(/\.cell\.sel \{[^}]*background:\s*#2B5AAE[^}]*color:\s*#FFFFFF/.test(css), '已選要藍色實心白字')
  assert(/\.cell\.taken::before/.test(css), '不可訂保留灰色叉')
  const time = loadUtil('utils/time.js')
  const ts = Date.UTC(2026, 10, 17, 4, 0) // 北京時間 11-17（周二）中午
  assert.deepStrictEqual({ ...time.dayTab('2026-11-17', ts) }, { top: '今天', bottom: '11-17' })
  assert.deepStrictEqual({ ...time.dayTab('2026-11-18', ts) }, { top: '明天', bottom: '11-18' })
  assert.deepStrictEqual({ ...time.dayTab('2026-11-19', ts) }, { top: '周四', bottom: '11-19' })
  assert.strictEqual(time.dayTab('2026-11-17', Date.UTC(2026, 10, 17, 15, 59)).top, '今天') // 北京 23:59 仍是今天
  const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/booking/index.wxml'), 'utf8')
  for (const t of ['可预订', '不可订', '我的选择', '<cart-bar']) assert(wxml.includes(t), `訂場頁缺少 ${t}`)
  assert(!wxml.includes('cart-fab'))
})

test('M2 活動列表：卡片標籤（活動時間／长期有效）和類型、剩餘份數', async () => {
  const list = must(await call(booking, 'oA', { action: 'products' }))
  const fixed = list.find(p => p._id === 'p2')
  const long = list.find(p => p._id === 'p1')
  assert.strictEqual(long.tag, '长期有效')
  assert.strictEqual(long.fixedDate, false)
  assert.strictEqual(fixed.fixedDate, true)
  assert(/^\d+月\d+日 \d{2}:\d{2}$/.test(fixed.tag), `標籤格式不對：${fixed.tag}`)
  const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/activity/index.wxml'), 'utf8')
  assert(wxml.includes('{{item.tag}}') && wxml.includes('剩余') && wxml.includes('<cart-bar'))
})

test('M3 底部結算欄：件數、整個購物車合計（不含失效項）、空的時按鈕變灰', async () => {
  let items = [{ type: 'court', date: D, court: 1, hour: 19 }, { type: 'court', date: '2026-11-09', court: 1, hour: 19 }, { type: 'product', productId: 'p1', qty: 2 }]
  const wx = { getStorageSync: () => items, setStorageSync: (_k, v) => (items = v), navigateTo() {} }
  const cart = loadUtil('utils/cart.js', { wx })
  const api = { call: async (svc, action, p) => { const r = await call(booking, 'oA', { action, ...p }); if (!r.ok) throw new Error(r.message); return r.data } }
  let def
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/components/cart-bar/index.js'), 'utf8'), {
    Component: d => (def = d), wx, console,
    require: n => (n.endsWith('/api') ? api : n.endsWith('/cart') ? cart : { formatFen: f => `¥${(f / 100).toFixed(2)}` })
  })
  const comp = { data: JSON.parse(JSON.stringify(def.data)), ...def.methods, properties: { mode: 'booking' } }
  comp.setData = patch => Object.assign(comp.data, patch)
  await comp.refresh()
  assert.strictEqual(comp.data.count, 4) // 2 格場地 + 2 張券
  assert.strictEqual(comp.data.courtCount, 2)
  // 11-09 那格已過去（失效），不計入：65 + 50×2
  const q = must(await call(booking, 'oA', { action: 'quote', items }))
  const expect = q.filter(i => i.valid).reduce((s, i) => s + i.price * i.qty, 0)
  assert.strictEqual(comp.data.totalText, `¥${(expect / 100).toFixed(2)}`)
  assert(q.some(i => !i.valid))
  assert.strictEqual(comp.data.empty, false)
  items = []
  await comp.refresh()
  assert.strictEqual(comp.data.empty, true)
  assert.strictEqual(comp.data.totalText, '¥0.00')
  assert(!fs.existsSync(path.join(ROOT, 'miniprogram/components/cart-fab')))
})

test('M4 活動詳情分享：標題、路徑直達該活動；已下架提示「活动已下架」並帶到活動列表', async () => {
  const share = loadUtil('utils/share.js', { wx: { getEnterOptionsSync: () => ({ scene: 1007 }) } })
  const p = { _id: 'p1', name: '周六团课', price: 8800 }
  const s = share.productShare(p, 'https://img/x.jpg', '¥88.00')
  assert.strictEqual(s.app.title, '周六团课 ¥88.00')
  assert(s.app.path.startsWith('/pages/product/index?id=p1&'))
  assert.strictEqual(s.app.imageUrl, 'https://img/x.jpg')
  assert(s.timeline.query.startsWith('id=p1&'))
  assert.strictEqual(share.isSinglePage(), false)
  // 從分享卡片打開已下架的活動
  must(await call(admin, 'oO', { action: 'productToggle', id: 'p1', onShelf: false }))
  const toasts = []
  const tabs = []
  const api = { toast: m => toasts.push(m), call: async (svc, action, x) => { const r = await call(booking, 'oA', { action, ...x }); if (!r.ok) throw Object.assign(new Error(r.message), r); return r.data } }
  const page = loadPage('miniprogram/pages/product/index.js', { '/api': api, '/cart': {}, '/checkout': {}, '/money': { formatFen: String }, '/share': share },
    { wx: { switchTab: o => tabs.push(o.url), getEnterOptionsSync: () => ({ scene: 1007 }) }, setTimeout: fn => fn(), getApp: () => ({ globalData: {} }) })
  page.onLoad({ id: 'p1', n: encodeURIComponent('周六团课'), pr: '8800' })
  await page.loadProduct()
  assert.deepStrictEqual(toasts, ['活动已下架'])
  assert.deepStrictEqual(tabs, ['/pages/activity/index'])
})

test('M5 朋友圈單頁模式：讀不到資料時顯示分享帶來的名稱和價格，不跳走、不彈同意畫面', async () => {
  const wx1154 = { getEnterOptionsSync: () => ({ scene: 1154 }), switchTab() { throw new Error('不應跳走') } }
  const share = loadUtil('utils/share.js', { wx: wx1154 })
  assert.strictEqual(share.isSinglePage(), true)
  const api = { toast() { throw new Error('不應提示') }, call: async () => { throw new Error('single page') } }
  const page = loadPage('miniprogram/pages/product/index.js', { '/api': api, '/cart': {}, '/checkout': {}, '/money': { formatFen: f => `¥${(f / 100).toFixed(2)}` }, '/share': share }, { wx: wx1154, setTimeout() {} })
  page.onLoad({ id: 'p1', n: encodeURIComponent('周六团课'), pr: '8800' })
  await page.loadProduct()
  assert.strictEqual(page.data.single.name, '周六团课')
  assert.strictEqual(page.data.single.priceText, '¥88.00')
  // 同意畫面不在單頁模式彈出
  let def
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/components/privacy-modal/index.js'), 'utf8'), {
    Component: d => (def = d), wx: { ...wx1154, getStorageSync: () => '' }, getApp: () => ({ globalData: {} }), console,
    require: n => (n.endsWith('/share') ? share : n.endsWith('/config') ? { PRIVACY_VERSION: 'V' } : { STORAGE_KEY: 'k' })
  })
  const comp = { data: { show: false }, setData(p) { Object.assign(this.data, p) } }
  def.lifetimes.attached.call(comp)
  assert.strictEqual(comp.data.show, false)
})

test('M6 只有訂場首頁、活動列表、活動詳情、球局詳情可以分享（澄清 N 節加入球局）', async () => {
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(x => (x.isDirectory() ? walk(path.join(d, x.name)) : [path.join(d, x.name)]))
  const sharing = walk(path.join(ROOT, 'miniprogram/pages'))
    .filter(f => f.endsWith('.js') && /onShareAppMessage|onShareTimeline/.test(fs.readFileSync(f, 'utf8')))
    .map(f => path.relative(path.join(ROOT, 'miniprogram'), f).split(path.sep).join('/'))
    .sort()
  assert.deepStrictEqual(sharing, ['pages/activity/index.js', 'pages/booking/index.js', 'pages/game/index.js', 'pages/product/index.js'])
  for (const f of sharing) {
    const src = fs.readFileSync(path.join(ROOT, 'miniprogram', f), 'utf8')
    assert(src.includes('onShareAppMessage') && src.includes('onShareTimeline'), `${f} 要同時支持轉發和朋友圈`)
  }
})

test('M7 「+ 添加时段」接在最後一段後面；已到 24:00 不能再加', async () => {
  const toasts = []
  const page = loadPage('miniprogram/pages/admin/prices/index.js', { '/api': { toast: m => toasts.push(m), call: async () => ({}) }, '/money': { formatFen: String, yuanToFen: Number }, '/time': { now: () => BASE, beijingParts: () => ({ year: 2026, month: 11, day: 10 }), pad: n => String(n).padStart(2, '0') } })
  page.data.form.weekday = '65.00'
  page.data.form.weekend = '100.00'
  page.addSlot()
  assert.deepStrictEqual(page.data.form.slots.map(x => [x.start, x.end]), [[9, 10]])
  page.data.form.slots[0].end = 17
  page.addSlot()
  assert.deepStrictEqual(page.data.form.slots.map(x => [x.start, x.end]), [[9, 17], [17, 18]])
  page.data.form.slots[1].end = 24
  page.addSlot()
  assert.strictEqual(page.data.form.slots.length, 2)
  assert.deepStrictEqual(toasts, ['已排到 24:00，无法再添加'])
})

// ---------------- 球局（2026-11-17，澄清 N 節） ----------------

const GSTART = Date.UTC(2026, 10, 11, 11, 0, 0) // 2026-11-11 19:00 北京時間
function seedGamePeople() {
  store.write('users', 'uC', { openid: 'oC', role: 'customer', phone: '13800003333', nickname: 'C', phoneBoundAt: BASE })
  store.write('users', 'uS', { openid: 'oS', role: 'staff', phone: '13900001111', nickname: '员工' })
  store.write('users', 'uH', { openid: 'oH', role: 'host', phone: '13900002222', nickname: '阿杰' })
  store.write('users', 'uH2', { openid: 'oH2', role: 'host', phone: '13900003333', nickname: 'Ken' })
}
const gameCells = (courts = [3, 4], hours = [19, 20]) => courts.flatMap(c => hours.map(h => ({ court: c, hour: h })))
async function publishGame(openid, extra = {}) {
  const r = must(await call(admin, openid, { action: 'gamePublish', game: {
    date: D, cells: gameCells(), title: '周三晚 中级局', desc: '中羽3–4级，双打轮转', tags: '中级、双打', priceM: 4500, priceF: 3500, ...extra
  } }))
  return r._id
}
async function joinGame(openid, gameId, gender, pay = true) {
  const r = must(await call(booking, openid, { action: 'gameJoin', gameId, gender }))
  if (pay) await payAndNotify(r.orderId)
  return r
}
const roster = id => doc('games', id).roster
const stateOf = (id, userId) => (roster(id).find(p => p.userId === userId) || {}).state
const gameItem = orderId => itemsOf(orderId)[0]

test('N1 發起球局：必填項一次列出；格子被鎖後客人訂不到；已訂的格子不能鎖', async () => {
  seedGamePeople()
  const miss = await call(admin, 'oO', { action: 'gamePublish', game: { date: D, cells: [], title: '', desc: '', priceM: 4500 } })
  mustFail(miss)
  assert.deepStrictEqual(miss.missing, ['场地', '标题', '详情说明', '女价格'])
  // 先有客人訂了 5 號場 19 點：球局不能鎖這格
  await buy('oA', [court(5, 19)])
  mustFail(await call(admin, 'oO', { action: 'gamePublish', game: { date: D, cells: [{ court: 5, hour: 19 }], title: 'x', desc: 'x', priceM: 1, priceF: 1 } }), /订走/)
  mustFail(await call(admin, 'oO', { action: 'gamePublish', game: { date: D, cells: [{ court: 6, hour: 18 }, { court: 6, hour: 20 }], title: 'x', desc: 'x', priceM: 1, priceF: 1 } }), /连续/)
  const id = await publishGame('oO')
  const g = doc('games', id)
  assert.strictEqual(g.startAt, GSTART)
  assert.strictEqual(g.endAt, GSTART + 2 * 3600 * 1000)
  assert.deepStrictEqual(g.tags, ['中级', '双打'])
  assert.strictEqual(doc('slot_locks', `${D}_3_19`).status, 'game')
  const sch = must(await call(booking, 'oB', { action: 'schedule', date: D }))
  const row = sch.hours.findIndex(h => h.hour === 19)
  assert.strictEqual(sch.cells[row][2].s, 'taken')
  mustFail(await checkout('oB', [court(3, 19)]), /预订/)
  // 管理端鎖場、解鎖都不能動球局的格子；營業時間不能縮掉球局時段
  const lk = must(await call(admin, 'oO', { action: 'setLocks', date: D, cells: [{ court: 3, hour: 19 }], lock: true }))
  assert.strictEqual(lk.failed.length, 1)
  must(await call(admin, 'oO', { action: 'setLocks', date: D, cells: [{ court: 3, hour: 19 }], lock: false }))
  assert.strictEqual(doc('slot_locks', `${D}_3_19`).status, 'game')
  mustFail(await call(admin, 'oO', { action: 'saveSpecial', date: D, closed: false, open: 9, close: 19 }), /已有订单/)
  checkInvariants()
})

test('N2 組局員只能用球局功能、只看到自己的球局；員工看到全部', async () => {
  seedGamePeople()
  const mine = await publishGame('oH')
  const other = await publishGame('oH2', { cells: gameCells([7], [19, 20]) })
  mustFail(await call(admin, 'oH', { action: 'orders' }), /无权限/)
  mustFail(await call(admin, 'oH', { action: 'verifyLookup', code: '123456' }), /无权限/)
  const list = must(await call(admin, 'oH', { action: 'gameList' }))
  assert.deepStrictEqual(list.map(g => g._id), [mine])
  mustFail(await call(admin, 'oH', { action: 'gameCancel', id: other }), /自己/)
  mustFail(await call(admin, 'oH', { action: 'setGender', userId: 'uA', gender: 'F' }), /无权限/)
  assert.strictEqual(must(await call(admin, 'oS', { action: 'gameList' })).length, 2)
  assert.strictEqual(doc('games', mine).hostName, '阿杰')
})

test('N3 報名付款：男女不同價；性別第一次選定後不能自行改；不能重複報名', async () => {
  seedGamePeople()
  const id = await publishGame('oO')
  mustFail(await call(booking, 'oA', { action: 'gameJoin', gameId: id }), /性别/)
  const a = await joinGame('oA', id, 'M')
  assert.strictEqual(doc('orders', a.orderId).totalFee, 4500)
  assert.strictEqual(doc('orders', a.orderId).status, 'active')
  assert.strictEqual(stateOf(id, 'uA'), 'j')
  assert.strictEqual(doc('users', 'uA').gender, 'M')
  mustFail(await call(booking, 'oA', { action: 'gameJoin', gameId: id, gender: 'F' }), /已报名/)
  const id2 = await publishGame('oO', { cells: gameCells([8], [19, 20]) })
  const a2 = await joinGame('oA', id2, 'F') // 帳號上已是男：照男價
  assert.strictEqual(doc('orders', a2.orderId).totalFee, 4500)
  assert.strictEqual(doc('users', 'uA').gender, 'M')
  const b = await joinGame('oB', id, 'F')
  assert.strictEqual(doc('orders', b.orderId).totalFee, 3500)
  const view = must(await call(booking, 'oC', { action: 'game', id }))
  assert.strictEqual(view.joined, 2)
  assert.deepStrictEqual(view.players.map(p => [p.nick, p.gender]), [['A', 'M'], ['B', 'F']])
  assert(!JSON.stringify(view).includes('1380000'), '名單不能有手機號')
  const mineView = must(await call(booking, 'oA', { action: 'game', id }))
  assert.strictEqual(mineView.mine.state, 'j')
  // 店員可以改性別，只影響之後的報名
  must(await call(admin, 'oS', { action: 'setGender', userId: 'uA', gender: 'F' }))
  assert.strictEqual(doc('users', 'uA').gender, 'F')
  assert.strictEqual(roster(id).find(p => p.userId === 'uA').gender, 'M')
  checkInvariants()
})

test('N4 男上限滿了男生候補、女生照常；有人退出，第一位符合的候補自動補上', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { capM: 1, cap: 3 })
  const a = await joinGame('oA', id, 'M')
  const b = await joinGame('oB', id, 'M')
  assert.strictEqual(b.waiting, true)
  assert.strictEqual(stateOf(id, 'uB'), 'w')
  const c = await joinGame('oC', id, 'F')
  assert.strictEqual(stateOf(id, 'uC'), 'j')
  const ov = must(await call(booking, 'oB', { action: 'orderDetail', orderId: b.orderId }))
  assert.strictEqual(ov.items[0].state, '候补第 1 位')
  // A 退出（開局前 15 分鐘之前）：全額退款，B 補上
  const it = gameItem(a.orderId)
  const r = must(await call(booking, 'oA', { action: 'refund', orderId: a.orderId, itemId: it._id }))
  assert.strictEqual(r.amount, 4500)
  assert.strictEqual(stateOf(id, 'uA'), undefined)
  assert.strictEqual(stateOf(id, 'uB'), 'j')
  assert.strictEqual(doc('orders', a.orderId).status, 'refunded')
  checkInvariants()
})

test('N5 開局前 15 分鐘之後不能自行退出；開局時仍在候補的自動退款；結束後訂單完成', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { cap: 1 })
  const a = await joinGame('oA', id, 'M')
  const b = await joinGame('oB', id, 'F')
  assert.strictEqual(stateOf(id, 'uB'), 'w')
  clock.now = GSTART - 14 * MIN
  mustFail(await call(booking, 'oA', { action: 'refund', orderId: a.orderId, itemId: gameItem(a.orderId)._id }), /已过可退时间/)
  clock.now = GSTART + MIN
  await runTimer()
  await runTimer()
  assert.strictEqual(gameItem(b.orderId).gameOut, 'nofill')
  assert.strictEqual(doc('orders', b.orderId).status, 'refunded')
  assert.strictEqual(stateOf(id, 'uB'), undefined)
  assert.strictEqual(doc('orders', a.orderId).status, 'active')
  clock.now = GSTART + 2 * 3600 * 1000 + MIN
  await runTimer()
  assert.strictEqual(gameItem(a.orderId).status, 'used')
  assert.strictEqual(doc('orders', a.orderId).status, 'completed')
  checkInvariants()
})

test('N6 移出並退款，空位補給候補；取消球局全部退款、格子放回、之後才付款的也退', async () => {
  seedGamePeople()
  const id = await publishGame('oH', { cap: 1 })
  const a = await joinGame('oA', id, 'M')
  const b = await joinGame('oB', id, 'F')
  const kicked = must(await call(admin, 'oH', { action: 'gameKick', id, itemId: gameItem(a.orderId)._id }))
  assert.strictEqual(kicked.amount, 4500)
  assert.strictEqual(gameItem(a.orderId).gameOut, 'kicked')
  assert.strictEqual(stateOf(id, 'uB'), 'j')
  const ov = must(await call(booking, 'oA', { action: 'orderDetail', orderId: a.orderId }))
  assert.strictEqual(ov.items[0].state, '被移出球局 · 已退款')
  // C 報名候補但還沒付款時，球局被取消；C 之後才付款 → 自動退款
  const c = await joinGame('oC', id, 'F', false)
  must(await call(admin, 'oH', { action: 'gameCancel', id }))
  assert.strictEqual(doc('games', id).status, 'cancelled')
  assert.strictEqual(store.read('slot_locks', `${D}_3_19`).doc, null)
  assert.strictEqual(doc('orders', b.orderId).status, 'refunded')
  await payAndNotify(c.orderId)
  assert.strictEqual(doc('orders', c.orderId).status, 'timeout_refunded')
  // 格子回到可訂
  must(await checkout('oB', [court(3, 19)]))
  mustFail(await call(booking, 'oA', { action: 'gameJoin', gameId: id }), /已取消/)
  assert.strictEqual(must(await call(booking, 'oA', { action: 'games' })).length, 0)
  checkInvariants()
})

test('N7 最少人數不足，開局前 2 小時自動取消並退款；夠人的不取消', async () => {
  seedGamePeople()
  const low = await publishGame('oO', { minPlayers: 3 })
  const ok = await publishGame('oO', { minPlayers: 1, cells: gameCells([8], [19, 20]) })
  const a = await joinGame('oA', low, 'M')
  await joinGame('oB', ok, 'F')
  clock.now = GSTART - 2 * 3600 * 1000 - MIN
  await runTimer()
  assert.strictEqual(doc('games', low).status, 'open')
  clock.now = GSTART - 2 * 3600 * 1000 + MIN
  await runTimer()
  assert.strictEqual(doc('games', low).status, 'cancelled')
  assert.strictEqual(doc('games', ok).status, 'open')
  assert.strictEqual(doc('orders', a.orderId).status, 'refunded')
  assert.strictEqual(store.read('slot_locks', `${D}_3_19`).doc, null)
  checkInvariants()
})

test('N8 待支付佔名額：5 分鐘沒付款名額放出；退款失敗由定時任務重試', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { cap: 1 })
  await joinGame('oA', id, 'M', false)
  const b = await joinGame('oB', id, 'F', false)
  assert.strictEqual(b.waiting, true)
  clock.now += 6 * MIN
  const c = await joinGame('oC', id, 'F') // A 的待支付已過期，不再佔名額
  assert.strictEqual(stateOf(id, 'uC'), 'j')
  await runTimer()
  assert.strictEqual(stateOf(id, 'uA'), undefined)
  // 移出時微信退款不明：定時任務用同一單號重試
  wechat.loseNextRefundResponse = true
  must(await call(admin, 'oO', { action: 'gameKick', id, itemId: gameItem(c.orderId)._id }))
  clock.now += 3 * MIN
  await runTimer()
  await runTimer()
  assert.strictEqual(doc('orders', c.orderId).status, 'refunded')
  checkInvariants()
})

test('N9 兩人同時搶最後一個名額：只有一人佔到名額，另一人排候補', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { cap: 1 })
  const [a, b] = await Promise.all([
    call(booking, 'oA', { action: 'gameJoin', gameId: id, gender: 'M' }),
    call(booking, 'oB', { action: 'gameJoin', gameId: id, gender: 'F' })
  ])
  must(a)
  must(b)
  const states = roster(id).map(p => p.state).sort()
  assert.deepStrictEqual(states, ['pj', 'pw'])
  await payAndNotify(a.data.orderId)
  await payAndNotify(b.data.orderId)
  assert.deepStrictEqual(roster(id).map(p => p.state).sort(), ['j', 'w'])
  checkInvariants()
})

test('N10 必填項一次列出全部沒填的（發起球局、編輯說明、商品保存）', async () => {
  const money = loadUtil('utils/money.js')
  const req = loadUtil('utils/required.js', { '/money': money })
  assert.deepStrictEqual([...req.gameMissing({ picked: 0, title: ' ', desc: '', priceM: '45', priceF: '' })], ['场地', '标题', '详情说明', '女价格'])
  assert.deepStrictEqual([...req.gameMissing({ picked: 4, title: 'a', desc: 'b', priceM: '45', priceF: '35' })], [])
  assert.deepStrictEqual([...req.gameMissing({ title: '', desc: 'b' }, true)], ['标题'])
  assert.deepStrictEqual([...req.productMissing({ name: '', images: [], price: '', stock: '3', fixedDate: true, activityDate: '', activityStartTime: '19:00' })], ['名称', '图片', '价格', '活动日期'])
  assert.deepStrictEqual({ ...req.flags(['标题', '女价格']) }, { title: true, priceF: true })
  // 頁面：按發布時不呼叫雲函數，提示全部沒填的項目並標紅
  const calls = []
  const page = loadPage('miniprogram/pages/admin/game-edit/index.js', { '/api': { call: async (...a) => calls.push(a), toast() {} }, '/money': money, '/required': req, '/image': {} })
  page.data.title = '周五局'
  page.submit()
  assert.strictEqual(calls.length, 0)
  assert.strictEqual(page.data.errText, '还有必填项没填：场地、详情说明、男价格、女价格。请填完再发布。')
  assert.deepStrictEqual({ ...page.data.err }, { cells: true, desc: true, priceM: true, priceF: true })
  const prod = loadPage('miniprogram/pages/admin/product-edit/index.js', { '/api': { call: async (...a) => calls.push(a), toast() {} }, '/money': money, '/required': req, '/image': {}, '/time': { now: () => BASE, beijingParts: () => ({ year: 2026, month: 11, day: 10 }), pad: n => String(n).padStart(2, '0') } })
  prod.data.name = '畅打券'
  prod.save()
  assert.strictEqual(calls.length, 0)
  assert.strictEqual(prod.data.errText, '还有必填项没填：图片、价格、库存。请填完再保存。')
})

test('N11 球局詳情頁：按鈕狀態、分享直達這場球局；球局已取消提示並帶到球局列表', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { cap: 1 })
  const money = { formatFen: f => `¥${(f / 100).toFixed(2)}` }
  const share = loadUtil('utils/share.js', { wx: { getEnterOptionsSync: () => ({ scene: 1007 }) } })
  const api = { toast: m => toasts.push(m), call: async (svc, action, x) => { const r = await call(svc === 'admin' ? admin : booking, 'oA', { action, ...x }); if (!r.ok) throw Object.assign(new Error(r.message), r); return r.data } }
  const toasts = []
  const tabs = []
  const app = { globalData: {} }
  const page = loadPage('miniprogram/pages/game/index.js', { '/api': api, '/checkout': {}, '/money': money, '/share': share, '/config': { LEGAL: { address: '泰兴路133号4楼' } } },
    { wx: { switchTab: o => tabs.push(o.url), getEnterOptionsSync: () => ({ scene: 1007 }) }, getApp: () => app, setTimeout: fn => fn() })
  page.onLoad({ id })
  await page.load()
  assert.strictEqual(page.data.g.button.text, '立即报名')
  const sh = page.onShareAppMessage()
  assert.strictEqual(sh.title, '周三晚 中级局 男¥45.00 女¥35.00')
  assert(sh.path.startsWith(`/pages/game/index?id=${id}&`))
  assert(page.onShareTimeline().query.startsWith(`id=${id}&`))
  await joinGame('oB', id, 'F') // 名額滿了
  await page.load()
  assert.strictEqual(page.data.g.button.text, '候补报名')
  await joinGame('oA', id, 'M')
  await page.load()
  assert.strictEqual(page.data.g.button.text, '候补第 1 位 · 查看订单')
  must(await call(admin, 'oO', { action: 'gameCancel', id }))
  must(await call(admin, 'oO', { action: 'gameCancel', id })) // 重複取消不出錯
  await page.load()
  assert.strictEqual(page.data.g.status, 'cancelled')
  assert.strictEqual(page.data.g.button.text, '已取消') // 已全額退款、移出名單
  // 球局記錄不存在時：提示並帶到球局列表
  page.onLoad({ id: 'G_NONE' })
  await page.load()
  assert.deepStrictEqual(toasts, ['球局已取消'])
  assert.deepStrictEqual(tabs, ['/pages/activity/index'])
  assert.strictEqual(app.globalData.activityTab, 'game')
})

test('N12 活動頁「活动｜球局」標籤；組局員的管理後台選單只有球局管理', async () => {
  seedGamePeople()
  await publishGame('oO')
  const api = { toast() {}, call: async (svc, action, x) => must(await call(booking, 'oA', { action, ...x })) }
  const app = { globalData: { activityTab: 'game' } }
  const page = loadPage('miniprogram/pages/activity/index.js', { '/api': api, '/cart': {}, '/money': { formatFen: f => `¥${(f / 100).toFixed(2)}` } }, { getApp: () => app })
  page.onShow()
  await new Promise(r => setTimeout(r, 30))
  assert.strictEqual(page.data.tab, 'game')
  assert.strictEqual(app.globalData.activityTab, '')
  assert.strictEqual(page.data.games.length, 1)
  assert.strictEqual(page.data.games[0].priceMText, '¥45.00')
  page.switchTab({ currentTarget: { dataset: { tab: 'product' } } })
  assert.strictEqual(page.data.tab, 'product')
  const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/activity/index.wxml'), 'utf8')
  assert(/<cart-bar wx:if="\{\{tab === 'product'\}\}"/.test(wxml), '底部結算欄只在活动標籤顯示')
  const menu = loadUtil('utils/admin-menu.js')
  assert.deepStrictEqual(JSON.parse(JSON.stringify(menu.filter(m => m.roles.includes('host')).map(m => m.key))), ['games'])
  assert(menu.find(m => m.key === 'games').roles.includes('staff'))
})

test('N13 報名走同一結算流程：呼叫 gameJoin 並帶性別；隱私政策寫明性別和名單公開', async () => {
  const calls = []
  let def = null
  const ctx = {
    module: { exports: {} }, console,
    wx: { showLoading() {}, hideLoading() {}, setStorageSync() {}, requestPayment: o => o.fail(), redirectTo: o => calls.push(['redirect', o.url]), showModal: o => o.success({ confirm: true }) },
    getApp: () => ({ userReady: Promise.resolve(), globalData: { user: { phone: '138' } } }),
    require: n => n.endsWith('/api') ? { call: async (svc, action, x) => { calls.push([action, x]); return { orderId: 'FX1', payment: {}, mock: false } }, toast() {} }
      : n.endsWith('/privacy') ? { ensure: async () => true } : n.endsWith('/config') ? { TPL_TIMEOUT_REFUND: '' } : {}
  }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/utils/checkout.js'), 'utf8'), ctx)
  const r = await ctx.module.exports.start({}, [], { action: 'gameJoin', params: { gameId: 'G1', gender: 'F' } })
  assert.strictEqual(r.ok, true)
  assert.deepStrictEqual(JSON.parse(JSON.stringify(calls[0])), ['gameJoin', { gameId: 'G1', gender: 'F' }])
  assert.deepStrictEqual(calls[1], ['redirect', '/pages/order/pay/index?id=FX1'])
  const legal = fs.readFileSync(path.join(ROOT, 'miniprogram/utils/legal.js'), 'utf8')
  assert(legal.includes('性别（你自己选择）') && legal.includes('报名名单') && legal.includes('组局员'))
  const cfg = fs.readFileSync(path.join(ROOT, 'miniprogram/config.js'), 'utf8')
  assert(/PRIVACY_VERSION: '2026-11-17'/.test(cfg))
})

test('N14 開局前 2 小時檢查：沒人報名也取消（不論有沒有設最少人數）；開局前不到 2 小時才發布的不自動取消', async () => {
  seedGamePeople()
  const empty = await publishGame('oO') // 沒設最少人數
  const someone = await publishGame('oO', { cells: gameCells([8], [19, 20]) })
  await joinGame('oA', someone, 'M')
  // 開局前 1 小時才發布：沒人報名也不取消
  clock.now = GSTART - 3600 * 1000
  const late = await publishGame('oO', { cells: gameCells([9], [19, 20]), minPlayers: 4 })
  await runTimer()
  await runTimer()
  assert.strictEqual(doc('games', empty).status, 'cancelled')
  assert.strictEqual(doc('games', empty).cancelReason, '开局前 2 小时无人报名，自动取消')
  assert.strictEqual(doc('games', someone).status, 'open')
  assert.strictEqual(doc('games', late).status, 'open')
  assert.strictEqual(doc('games', late).autoChecked, true)
  const view = must(await call(booking, 'oB', { action: 'game', id: late }))
  assert.strictEqual(view.autoCancel, false)
  checkInvariants()
})

// ---------------- Codex 2026-11-16 複查 G1–G3（澄清 O 節） ----------------

test('O1 取消球局後、標記退款前數據庫出錯：定時任務自動補退全部已付款的人', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { cap: 1 })
  const a = await joinGame('oA', id, 'M')
  const b = await joinGame('oB', id, 'F') // 候補
  const real = F.db.collection
  F.db.collection = n => {
    const c = real(n)
    if (n === 'order_items') {
      const w = c.where
      c.where = q => {
        const x = w(q)
        const up = x.update
        x.update = async p => {
          if (p.data && p.data.gameOut === 'cancelled') throw new Error('database unavailable')
          return up(p)
        }
        return x
      }
    }
    return c
  }
  try {
    must(await call(admin, 'oO', { action: 'gameCancel', id })) // 取消已成立，退款交給定時任務
  } finally {
    F.db.collection = real
  }
  assert.strictEqual(doc('games', id).status, 'cancelled')
  assert.strictEqual(doc('games', id).refundPending, true)
  assert.strictEqual(doc('orders', a.orderId).status, 'active')
  for (let n = 0; n < 3; n++) {
    clock.now += MIN
    await runTimer()
  }
  assert.strictEqual(doc('orders', a.orderId).status, 'refunded')
  assert.strictEqual(doc('orders', b.orderId).status, 'refunded')
  assert.strictEqual(wechat.refundedTotal(a.orderId), 4500)
  assert.strictEqual(wechat.refundedTotal(b.orderId), 3500)
  assert.strictEqual(doc('games', id).refundPending, false)
  checkInvariants()
})

test('O2 開局前申請退出、開局後才退款成功：候補不會被補上，按「候补未补上」全額退款', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { cap: 1 })
  const a = await joinGame('oA', id, 'M')
  const b = await joinGame('oB', id, 'F')
  const real = cloudPay.refund
  try {
    cloudPay.refund = async () => {
      throw new Error('offline before send')
    }
    must(await call(booking, 'oA', { action: 'refund', orderId: a.orderId, itemId: gameItem(a.orderId)._id }))
    // 開局前 2 小時的檢查照常（A 還在名單上，不取消）；微信一直聯絡不上，退款到開局後才成功
    clock.now = GSTART - 2 * 3600 * 1000 + MIN
    await runTimer()
    assert.strictEqual(doc('games', id).autoChecked, true)
  } finally {
    cloudPay.refund = real
  }
  assert.strictEqual(stateOf(id, 'uB'), 'w', 'O2-1')
  clock.now = GSTART + MIN
  await runTimer()
  await runTimer()
  await runTimer()
  assert.strictEqual(doc('orders', a.orderId).status, 'refunded', 'O2-2')
  assert.notStrictEqual(stateOf(id, 'uB'), 'j')
  assert.strictEqual(gameItem(b.orderId).gameOut, 'nofill', 'O2-3')
  assert.strictEqual(doc('orders', b.orderId).status, 'refunded', 'O2-4')
  assert.strictEqual(wechat.refundedTotal(b.orderId), 3500, 'O2-5')
  // 開局前的正常補位照常
  const g = doc('games', id)
  const games = require('../cloudfunctions/_shared/games')
  const before = games.promote({ ...g, status: 'open', roster: [{ userId: 'x', gender: 'M', state: 'w', at: 1, itemId: 'i' }] }, g.startAt - MIN)
  assert.deepStrictEqual(before.promoted, ['x'])
  const cancelled = games.promote({ ...g, status: 'cancelled', roster: [{ userId: 'x', gender: 'M', state: 'w', at: 1, itemId: 'i' }] }, g.startAt - MIN)
  assert.deepStrictEqual(cancelled.promoted, [])
  checkInvariants()
})

test('O3 發布球局途中那天被設為休息：發布被拒絕，不會在休息日鎖場', async () => {
  seedGamePeople()
  let enter
  let release
  const reached = new Promise(r => (enter = r))
  const wait = new Promise(r => (release = r))
  const real = F.db.collection
  let once = false
  // 發布第一次讀日期鎖時暫停，這時有人把那天設為休息（Codex G3 的重現方法）
  F.db.collection = n => {
    const c = real(n)
    if (n === 'locks') {
      const d = c.doc.bind(c)
      c.doc = docId => {
        const x = d(docId)
        const g = x.get.bind(x)
        x.get = async () => {
          if (docId === `day_${D}` && !once) {
            once = true
            enter()
            await wait
          }
          return g()
        }
        return x
      }
    }
    return c
  }
  let publishing
  try {
    publishing = call(admin, 'oO', { action: 'gamePublish', game: { date: D, cells: [{ court: 1, hour: 19 }], title: 'Late', desc: 'd', priceM: 5000, priceF: 4000 } })
    await reached
    F.db.collection = real
    must(await call(admin, 'oO', { action: 'saveSpecial', date: D, closed: true }))
  } finally {
    F.db.collection = real
    release()
  }
  const r = await publishing
  assert(!r.ok, `應該被拒絕：${JSON.stringify(r)}`)
  assert.strictEqual(all('games').length, 0)
  assert.strictEqual(all('slot_locks').filter(l => l.status === 'game').length, 0)
  // 反過來：先發布成功，再設休息日 → 因為有球局，休息日保存被擋下
  must(await call(admin, 'oO', { action: 'deleteSpecial', id: `special_${D}` }))
  await publishGame('oO')
  mustFail(await call(admin, 'oO', { action: 'saveSpecial', date: D, closed: true }), /已有订单/)
})

function failCancelMark() {
  const real = F.db.collection
  F.db.collection = n => {
    const c = real(n)
    if (n === 'order_items') {
      const w = c.where
      c.where = q => {
        const x = w(q)
        const up = x.update
        x.update = async p => {
          if (p.data && p.data.gameOut === 'cancelled') throw new Error('one update request failed')
          return up(p)
        }
        return x
      }
    }
    return c
  }
  return () => (F.db.collection = real)
}

test('O4 取消後標記退款一直失敗、拖過結束時間：卡片不會被當成「已使用」，恢復後全額退款，退完才清待辦', async () => {
  seedGamePeople()
  const id = await publishGame('oO')
  const a = await joinGame('oA', id, 'M')
  const restore = failCancelMark()
  try {
    must(await call(admin, 'oO', { action: 'gameCancel', id }))
    clock.now = doc('games', id).endAt + MIN
    await runTimer()
    assert.strictEqual(gameItem(a.orderId).status, 'active', '取消的球局不能標已使用')
    assert.strictEqual(doc('games', id).refundPending, true)
  } finally {
    restore()
  }
  await runTimer()
  await runTimer()
  assert.strictEqual(wechat.refundedTotal(a.orderId), 4500)
  assert.strictEqual(doc('orders', a.orderId).status, 'refunded')
  assert.strictEqual(gameItem(a.orderId).status, 'refunded')
  assert.strictEqual(doc('games', id).refundPending, false)
  checkInvariants()
})

test('O4b 舊版本已誤標「已使用」又清了待辦的取消球局：執行 initdb 後定時任務補退', async () => {
  seedGamePeople()
  const id = await publishGame('oO')
  const a = await joinGame('oA', id, 'M')
  must(await call(admin, 'oO', { action: 'gameCancel', id }))
  // 模擬舊版本留下的錯誤資料：退款前卡片被標成已使用、待辦被清掉
  const restoreRefund = cloudPay.refund
  store.write('order_items', gameItem(a.orderId)._id, { ...gameItem(a.orderId), status: 'used', gameOut: undefined, refunding: '', refundedFee: 0, refundingFee: 0 })
  store.write('games', id, { ...doc('games', id), refundPending: false })
  for (const r of all('refunds')) store.write('refunds', r._id, null)
  wechat.refunds = {}
  store.write('orders', a.orderId, { ...doc('orders', a.orderId), status: 'completed', refundedFee: 0, refundCount: 0, refundSeq: 0 })
  cloudPay.refund = restoreRefund
  const r = await call(F.loadFn('initdb'), '', {})
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.migration.gamesRefundReopened)), [id])
  clock.now += 2 * MIN
  await runTimer()
  assert.strictEqual(wechat.refundedTotal(a.orderId), 4500)
  assert.strictEqual(gameItem(a.orderId).status, 'refunded')
  assert.strictEqual(doc('games', id).refundPending, false)
})

test('O4c 結束後只把「已報名」標成已使用：候補（開局標記失敗時）不會被誤標；開局後才輪到檢查的不再自動取消', async () => {
  seedGamePeople()
  const id = await publishGame('oO', { capM: 1, minPlayers: 3 })
  const a = await joinGame('oA', id, 'M')
  const b = await joinGame('oB', id, 'M')
  assert.strictEqual(stateOf(id, 'uB'), 'w')
  // 定時任務停過：直接到開局後才第一次執行；開局時候補的標記被擋住
  const real = F.db.collection
  F.db.collection = n => {
    const c = real(n)
    if (n === 'order_items') {
      const w = c.where
      c.where = q => {
        const x = w(q)
        const up = x.update
        x.update = async p => {
          if (p.data && p.data.gameOut === 'nofill') throw new Error('db error')
          return up(p)
        }
        return x
      }
    }
    return c
  }
  try {
    clock.now = doc('games', id).endAt + MIN
    await runTimer()
  } finally {
    F.db.collection = real
  }
  assert.strictEqual(doc('games', id).status, 'open', '開局後才檢查，不自動取消')
  assert.strictEqual(gameItem(a.orderId).status, 'used')
  assert.strictEqual(gameItem(b.orderId).status, 'active', '候補不能標已使用')
  await runTimer()
  await runTimer()
  assert.strictEqual(gameItem(b.orderId).gameOut, 'nofill')
  assert.strictEqual(wechat.refundedTotal(b.orderId), 4500)
  assert.strictEqual(doc('orders', a.orderId).status, 'completed')
  checkInvariants()
})

// ---------------- 通知（2026-12-13，澄清 P 節） ----------------

const TPL_ENV = {
  TPL_START: 'T_START', TPL_START_FIELDS: 'thing1,time2,thing3,thing4',
  TPL_REFUND: 'T_REFUND', TPL_REFUND_FIELDS: 'amount1,phrase2,character_string3,time4',
  TPL_GAME: 'T_GAME', TPL_GAME_FIELDS: 'thing1,phrase2,time3,thing4'
}
async function withTpl(fn) {
  Object.assign(process.env, TPL_ENV)
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(TPL_ENV)) delete process.env[k]
  }
}
const msgs = tmpl => wechat.messages.filter(m => m.templateId === tmpl)
const kindsOf = r => (r.subscribe || []).map(x => x.kind)
const SLOT19 = Date.UTC(2026, 10, 11, 11, 0, 0) // 11-11 19:00 北京時間

test('P1 新訂單群消息：場地按日期和場號合併連續時段，一行一段；核銷也發群消息', async () => {
  const id = await buy('oA', [court(3, 19), court(3, 20), court(5, 19), product('p1', 2)])
  const text = all('notices').filter(n => n.type === 'order').pop().text
  const lines = text.split('\n')
  assert(lines.includes('11月11日 19:00–21:00 3号场'), text)
  assert(lines.includes('11月11日 19:00–20:00 5号场'), text)
  assert(lines.includes('畅打券 ×2'), text)
  assert(lines.some(l => l.includes('138****1111')), text)
  const it = itemsOf(id).find(i => i.kind === 'product')
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1, reqId: 'req12345678' }))
  must(await call(admin, 'oO', { action: 'verifyConfirm', itemId: it._id, qty: 1, reqId: 'req12345678' })) // 重試不重複發
  const v = all('notices').filter(n => n.type === 'verify')
  assert.strictEqual(v.length, 1)
  assert.strictEqual(v[0].text, `【核销】畅打券 ×1\n券码：${it.code} · 核销人：老板\n客人：138****1111`)
})

test('P2 付款後詢問哪幾種通知：訂場 2 種、長期券只問退款、固定日期活動 2 種、不到 1 小時開場不問開場提醒、沒填模板不問', async () => {
  const none = must(await checkout('oA', [court(3, 19)]))
  assert.deepStrictEqual(kindsOf(none), [])
  await call(booking, 'oA', { action: 'cancel', orderId: none.orderId })
  await withTpl(async () => {
    const c = must(await checkout('oA', [court(3, 19)]))
    assert.deepStrictEqual(kindsOf(c), ['start', 'refund'])
    assert.strictEqual(doc('orders', c.orderId).firstStartAt, SLOT19)
    assert.deepStrictEqual(kindsOf(must(await call(booking, 'oA', { action: 'repay', orderId: c.orderId }))), ['start', 'refund'])
    await payAndNotify(c.orderId)
    const p = must(await checkout('oA', [product('p1')]))
    assert.deepStrictEqual(kindsOf(p), ['refund'])
    await payAndNotify(p.orderId)
    const f = must(await checkout('oB', [product('p2')]))
    assert.deepStrictEqual(kindsOf(f), ['start', 'refund'])
    await payAndNotify(f.orderId)
    clock.now = SLOT19 - 50 * MIN
    const late = must(await checkout('oB', [court(4, 19)]))
    assert.deepStrictEqual(kindsOf(late), ['refund'])
  })
})

test('P3 開場提醒：開始前 1 小時發一條、只提醒最早一場；最早一場退了改提醒下一場；沒允許不發', async () => {
  await withTpl(async () => {
    const a = must(await checkout('oA', [court(3, 19), court(3, 21)]))
    await payAndNotify(a.orderId)
    const r = must(await call(booking, 'oA', { action: 'subscribe', orderId: a.orderId, kinds: ['start', 'refund', 'game', 'xx'] }))
    assert.deepStrictEqual([...r.kinds], ['start', 'refund'], 'P3-1')
    const b = must(await checkout('oB', [court(4, 19), court(4, 21)]))
    await payAndNotify(b.orderId)
    must(await call(booking, 'oB', { action: 'subscribe', orderId: b.orderId, kinds: ['start'] }))
    const c = await buy('oA', [court(6, 19)]) // 沒允許
    // B 退掉 19 點那場：提醒改到 21 點
    clock.now = SLOT19 - 3 * 3600 * 1000
    const b19 = itemsOf(b.orderId).find(i => i.hour === 19)
    must(await call(booking, 'oB', { action: 'refund', orderId: b.orderId, itemId: b19._id }))
    clock.now = SLOT19 - 61 * MIN
    await runTimer()
    assert.strictEqual(msgs('T_START').length, 0, 'P3-2')
    clock.now = SLOT19 - 59 * MIN
    await runTimer()
    await runTimer()
    let m = msgs('T_START')
    assert.strictEqual(m.length, 1, 'P3-3')
    assert.strictEqual(m[0].touser, 'oA', 'P3-4')
    assert.strictEqual(m[0].page, `pages/order/detail/index?id=${a.orderId}`, 'P3-5')
    assert.deepStrictEqual(m[0].data, { thing1: { value: '羽毛球场 3号场' }, time2: { value: '2026-11-11 19:00' }, thing3: { value: '飞翔球馆' }, thing4: { value: '请提前到场，祝你打球愉快' } }, 'P3-6')
    clock.now = SLOT19 + 61 * MIN // 21 點前 59 分鐘
    await runTimer()
    m = msgs('T_START')
    assert.strictEqual(m.length, 2, 'A 只提醒最早一場，B 改提醒 21 點')
    assert.strictEqual(m[1].touser, 'oB', 'P3-7')
    assert.strictEqual(m[1].data.time2.value, '2026-11-11 21:00', 'P3-8')
    assert(!m.some(x => x.page.endsWith(c)))
    // 付款時已不到 1 小時：允許了也不發
    const late = must(await checkout('oB', [court(7, 21)]))
    await payAndNotify(late.orderId)
    must(await call(booking, 'oB', { action: 'subscribe', orderId: late.orderId, kinds: ['refund'] }))
    assert.deepStrictEqual(kindsOf(must(await call(booking, 'oB', { action: 'orderDetail', orderId: late.orderId }))), [], 'P3-9')
  })
})

test('P4 退款通知：每張訂單第一次退款成功時發一條（金額、原因、訂單號）；沒允許不發', async () => {
  await withTpl(async () => {
    const a = must(await checkout('oA', [court(3, 19), court(3, 20)]))
    await payAndNotify(a.orderId)
    must(await call(booking, 'oA', { action: 'subscribe', orderId: a.orderId, kinds: ['refund'] }))
    for (const it of itemsOf(a.orderId)) must(await call(booking, 'oA', { action: 'refund', orderId: a.orderId, itemId: it._id }))
    const m = msgs('T_REFUND')
    assert.strictEqual(m.length, 1)
    const price = itemsOf(a.orderId)[0].price
    assert.strictEqual(m[0].data.amount1.value, `${(price / 100).toFixed(2)}元`)
    assert.strictEqual(m[0].data.phrase2.value, '退款成功')
    assert.strictEqual(m[0].data.character_string3.value, a.orderId)
    // 沒允許的訂單不發
    const b = await buy('oB', [court(4, 19)])
    must(await call(booking, 'oB', { action: 'refund', orderId: b, itemId: itemsOf(b)[0]._id }))
    assert.strictEqual(msgs('T_REFUND').length, 1)
    // 發送失敗（例如客人在微信設定裡關了）不影響退款
    const c = must(await checkout('oB', [court(5, 19)]))
    await payAndNotify(c.orderId)
    must(await call(booking, 'oB', { action: 'subscribe', orderId: c.orderId, kinds: ['refund'] }))
    wechat.failMessages = true
    must(await call(booking, 'oB', { action: 'refund', orderId: c.orderId, itemId: itemsOf(c.orderId)[0]._id }))
    assert.strictEqual(doc('orders', c.orderId).status, 'refunded')
  })
})

test('P5 球局變動：候補補上、被移出、球局取消都通知（客人允許了才發）', async () => {
  await withTpl(async () => {
    seedGamePeople()
    const id = await publishGame('oO', { cap: 1 })
    const a = await joinGame('oA', id, 'M')
    const b = await joinGame('oB', id, 'F')
    assert.deepStrictEqual(kindsOf(b), ['start', 'refund', 'game'])
    for (const [o, x] of [['oA', a], ['oB', b]]) must(await call(booking, o, { action: 'subscribe', orderId: x.orderId, kinds: ['start', 'refund', 'game'] }))
    // A 退出：B 補上，定時任務發「候补成功」
    must(await call(booking, 'oA', { action: 'refund', orderId: a.orderId, itemId: gameItem(a.orderId)._id }))
    assert.strictEqual(stateOf(id, 'uB'), 'j')
    await runTimer()
    await runTimer()
    let g = msgs('T_GAME')
    assert.strictEqual(g.length, 1)
    assert.strictEqual(g[0].touser, 'oB')
    assert.strictEqual(g[0].data.phrase2.value, '候补成功')
    assert.strictEqual(g[0].data.thing4.value, '你已报名这场球局，请准时到场哦~')
    // 移出 B：發移出通知（這張訂單的球局變動已發過一條，不再發）
    must(await call(admin, 'oO', { action: 'gameKick', id, itemId: gameItem(b.orderId)._id }))
    assert.strictEqual(msgs('T_GAME').length, 1)
    // 另一場：取消時通知已付款的人
    const id2 = await publishGame('oO', { cells: gameCells([8], [19, 20]) })
    const c = await joinGame('oC', id2, 'F')
    must(await call(booking, 'oC', { action: 'subscribe', orderId: c.orderId, kinds: ['game', 'refund'] }))
    must(await call(admin, 'oO', { action: 'gameCancel', id: id2 }))
    g = msgs('T_GAME')
    assert.strictEqual(g.length, 2)
    assert.strictEqual(g[1].touser, 'oC')
    assert.strictEqual(g[1].data.phrase2.value, '已取消')
    assert.strictEqual(g[1].data.thing4.value, '球局已取消，报名费全额原路退回')
    assert.strictEqual(msgs('T_REFUND').filter(m => m.touser === 'oC').length, 1)
    // 付款當下就補上的不算候補成功
    const id3 = await publishGame('oO', { cells: gameCells([9], [19, 20]) })
    const d = await joinGame('oA', id3, 'M')
    must(await call(booking, 'oA', { action: 'subscribe', orderId: d.orderId, kinds: ['game'] }))
    await runTimer()
    assert.strictEqual(msgs('T_GAME').length, 2)
    // 被移出的通知（新一張訂單）
    const id4 = await publishGame('oO', { cells: gameCells([10], [19, 20]) })
    const e = await joinGame('oB', id4, 'F')
    must(await call(booking, 'oB', { action: 'subscribe', orderId: e.orderId, kinds: ['game'] }))
    must(await call(admin, 'oO', { action: 'gameKick', id: id4, itemId: gameItem(e.orderId)._id }))
    assert.strictEqual(msgs('T_GAME').pop().data.phrase2.value, '已移出')
    checkInvariants()
  })
})

test('P6 前端：付款成功回調裡直接詢問通知並回報；訂單詳情「开场提醒」補開', async () => {
  const calls = []
  const asked = []
  const wx = {
    requestSubscribeMessage: o => {
      asked.push(o.tmplIds)
      o.success({ T_START: 'accept', T_REFUND: 'reject' })
    },
    requestPayment: o => o.success(),
    showToast() {}
  }
  const api = { call: async (svc, action, x) => (calls.push([action, x]), { kinds: x.kinds }), toast() {} }
  const subMod = { module: { exports: {} }, wx, console, require: () => api }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/utils/subscribe.js'), 'utf8'), subMod)
  const ctx = { module: { exports: {} }, console, wx, getApp: () => ({}), require: n => (n.endsWith('/subscribe') ? subMod.module.exports : n.endsWith('/api') ? api : {}) }
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'miniprogram/utils/checkout.js'), 'utf8'), ctx)
  const list = [{ kind: 'start', tmplId: 'T_START' }, { kind: 'refund', tmplId: 'T_REFUND' }]
  assert.strictEqual(await ctx.module.exports.payOrder('FX1', {}, false, list), true)
  assert.deepStrictEqual(JSON.parse(JSON.stringify(asked)), [['T_START', 'T_REFUND']])
  assert.deepStrictEqual(JSON.parse(JSON.stringify(calls)), [['subscribe', { orderId: 'FX1', kinds: ['start'] }]])
  // 沒有可詢問的：不彈框
  assert.strictEqual(await ctx.module.exports.payOrder('FX2', {}, false, []), true)
  assert.strictEqual(asked.length, 1)
  const src = fs.readFileSync(path.join(ROOT, 'miniprogram/utils/checkout.js'), 'utf8')
  assert(!src.includes('TPL_TIMEOUT_REFUND'))
  const page = loadPage('miniprogram/pages/order/detail/index.js', { '/api': { call: async () => ({ order: { totalFee: 1, refundedFee: 0 }, items: [], subscribe: list }), toast() {} }, '/money': { formatFen: String }, '/subscribe': subMod.module.exports }, { wx })
  page.onLoad({ id: 'FX3' })
  await page.load()
  assert.strictEqual(page.data.subText, '开场提醒')
  page.openNotice()
  await new Promise(r => setTimeout(r, 20))
  assert.strictEqual(asked.length, 2)
  assert.deepStrictEqual(JSON.parse(JSON.stringify(calls.pop())), ['subscribe', { orderId: 'FX3', kinds: ['start'] }])
})

test('P7 訂閱消息欄位格式符合微信限制（thing 20 字、amount 元、character_string 只留字母數字）', async () => {
  const sub = require('../cloudfunctions/_shared/subscribe')
  assert.strictEqual(sub.format('thing1', { text: '一二三四五六七八九十一二三四五六七八九十多出来' }), '一二三四五六七八九十一二三四五六七八九十')
  assert.strictEqual(sub.format('amount2', { fen: 13000 }), '130.00元')
  assert.strictEqual(sub.format('character_string3', 'FX-12_ab 中'), 'FX-12_ab')
  assert.strictEqual(sub.format('time4', { ts: SLOT19 }), '2026-11-11 19:00')
  assert.strictEqual(sub.format('phrase5', { text: '候补成功了吗' }), '候补成功了')
  assert.strictEqual(sub.format('phrase2', { text: '你申请的退款已原路退回', short: '退款成功' }), '退款成功')
  assert.strictEqual(sub.format('thing2', { text: '退款成功，已原路退回', short: '退款成功' }), '退款成功，已原路退回')
})

test('P10 退款群消息寫明退了什麼：場地（合併連續時段）、商品張數、球局、退款失敗', async () => {
  const a = await buy('oA', [court(3, 19), court(3, 20), court(5, 19), product('p1', 3)])
  const its = itemsOf(a)
  const c3 = its.filter(i => i.court === 3)
  must(await call(admin, 'oO', { action: 'refund', orderId: a, parts: c3.map(i => ({ itemId: i._id, amount: i.price })) }))
  let t = all('notices').filter(n => n.type === 'refund').pop().text
  assert.strictEqual(t.split('\n')[0], `【管理端退款】${'¥' + ((c3[0].price * 2) / 100).toFixed(2)}`, t)
  assert(t.split('\n').includes('11月11日 19:00–21:00 3号场'), t)
  assert(!t.includes('5号场'), t)
  const p = its.find(i => i.kind === 'product')
  must(await call(booking, 'oA', { action: 'refund', orderId: a, itemId: p._id, qty: 2 }))
  t = all('notices').filter(n => n.type === 'refund').pop().text
  assert(t.split('\n').includes('畅打券 ×2'), t)
  assert(t.startsWith('【客人自行退款】¥100.00'), t)
  // 球局
  seedGamePeople()
  const id = await publishGame('oO')
  const g = await joinGame('oB', id, 'F')
  must(await call(admin, 'oO', { action: 'gameKick', id, itemId: gameItem(g.orderId)._id }))
  t = all('notices').filter(n => n.type === 'refund').pop().text
  assert(t.split('\n').includes('球局：周三晚 中级局（女）'), t)
  assert(t.includes('（被移出球局）'), t)
  // 退款被微信拒絕
  wechat.rejectRefunds = true
  const b = await buy('oB', [court(6, 19)])
  await call(booking, 'oB', { action: 'refund', orderId: b, itemId: itemsOf(b)[0]._id })
  t = all('notices').filter(n => n.type === 'refund').pop().text
  assert(t.startsWith('【退款失败，请人工处理】'), t)
  assert(t.split('\n').includes('11月11日 19:00–20:00 6号场'), t)
})

test('P10b 超時付款自動退款：群消息列出整張訂單內容', async () => {
  const o = must(await checkout('oA', [court(3, 19), product('p1')]))
  must(await call(booking, 'oA', { action: 'cancel', orderId: o.orderId }))
  await payAndNotify(o.orderId) // 取消後付款窗口仍開著時付了款：系統自動全額退款
  assert.strictEqual(doc('orders', o.orderId).status, 'timeout_refunded')
  const t = all('notices').filter(n => n.type === 'refund').pop()
  assert(t, '應有退款群消息')
  assert(t.text.startsWith('【超时付款自动退款】'), t.text)
  assert(t.text.split('\n').includes('11月11日 19:00–20:00 3号场'), t.text)
  assert(t.text.split('\n').includes('畅打券 ×1'), t.text)
})

;(async () => {
  let failed = 0
  for (const t of tests) {
    seed()
    try {
      await t.fn()
      checkInvariants()
      console.log(`✓ ${t.name}`)
    } catch (e) {
      failed++
      console.log(`✗ ${t.name}\n    ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n    ') : e}`)
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通過（事務衝突自動重試 ${F.stats.txConflicts} 次）`)
  if (failed) {
    console.log('有測試失敗')
    process.exit(1)
  }
  console.log('全部通過')
})()
