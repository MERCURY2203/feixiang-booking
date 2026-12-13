// 客人通知授權（澄清 P7、P8）：微信只允許在「點擊」或「付款成功回調」裡彈出詢問框，
// 所以 ask 必須在這兩種時機裡「直接」呼叫，不能先 await 別的事情。
// list：雲函數給的 [{ kind, tmplId }]；客人允許了哪幾種，回報給雲函數記在訂單上。
const api = require('./api')

const ACCEPT = ['accept', 'acceptWithAudio', 'acceptWithAlert']

function ask(orderId, list) {
  if (!list || !list.length || !wx.requestSubscribeMessage) return Promise.resolve([])
  return new Promise(resolve => {
    wx.requestSubscribeMessage({
      tmplIds: list.map(x => x.tmplId),
      success: res => {
        const kinds = list.filter(x => ACCEPT.includes(res[x.tmplId])).map(x => x.kind)
        if (!kinds.length) return resolve([])
        api.call('booking', 'subscribe', { orderId, kinds }).then(r => resolve(r.kinds || kinds), () => resolve([]))
      },
      fail: () => resolve([])
    })
  })
}

module.exports = { ask }
