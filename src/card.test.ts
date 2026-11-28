import { describe, expect, it } from 'vitest'
import { isCardLike, parseCardText, readCard, readQuotedCard } from './card.js'

const TITLE = '【4K】Never Gonna Give You Up - Rick Astley'

/** 官方文档 C2C_MESSAGE_CREATE 页「事件示例 2」的原文（微信小程序，不是 B 站） */
const OFFICIAL_WECHAT_EXAMPLE = {
  id: 'ROBOT1.0_yyyy',
  author: { id: 'B2C3', user_openid: 'B2C3', username: '', bot: false },
  content: '[卡片消息] 小程序\n摘要: [每日打卡]快来完成今日学习打卡',
  message_type: 3,
  ark_data: {
    ark_type: 'miniapp',
    ark_name: '小程序',
    prompt: '[每日打卡]快来完成今日学习打卡',
    fields: {
      title: '快来完成今日学习打卡',
      source: '学习助手',
      tag: '微信小程序',
      preview: 'https://pubminishare-30161.picsz.qpic.cn/preview_a1b2c3d4',
      source_logo: 'https://miniapp.gtimg.cn/generated-icon/app_a1b2c3d4.png',
      tag_icon: 'https://miniapp.gtimg.cn/public/miniwx.png',
    },
  },
  message_scene: { source: 'default', ext: ['msg_idx=REFIDX_yyyy=='] },
  timestamp: '2026-07-21T10:01:00+08:00',
}

/** 第三方实测贴出来的手机端形态：正文是平台渲染的扁平文本，ark_data 为空 */
const TEXT_FORM = {
  id: 'ROBOT1.0_EXAMPLE',
  content: '[卡片消息] 小程序\n摘要: [QQ小程序]某视频\n title: 某视频\npreview: https://qq.ugcimg.cn/v1/abc\nsource: 哔哩哔哩',
  message_type: 3,
  ark_data: null,
  attachments: [],
  group_openid: 'GROUP_OPENID',
}

describe('parseCardText', () => {
  it('拆出逐行字段，键统一成小写英文', () => {
    expect(Object.fromEntries(parseCardText('[卡片消息] 小程序\n摘要: [QQ小程序]标题\n title： 标题 \nsource：哔哩哔哩')!)).toEqual({
      摘要: '[QQ小程序]标题',
      title: '标题',
      source: '哔哩哔哩',
    })
    expect(Object.fromEntries(parseCardText('[卡片消息] 卡片\n标题: 甲\n描述: 乙\n来源: 丙')!)).toEqual({ title: '甲', desc: '乙', source: '丙' })
  })

  it('同一键只认第一次；不是卡片文本返回 null', () => {
    expect(parseCardText('[卡片消息] 小程序\ntitle: 甲\ntitle: 乙')!.get('title')).toBe('甲')
    expect(parseCardText('大家早上好呀')).toBeNull()
  })
})

describe('readCard', () => {
  it('官方示例（微信小程序）不是 B 站卡片', () => {
    expect(readCard(OFFICIAL_WECHAT_EXAMPLE)).toBeNull()
  })

  it('平台渲染的文本形态：标题、来源、封面都读得出来，没有链接', () => {
    expect(readCard(TEXT_FORM)).toEqual({
      title: '某视频',
      source: '哔哩哔哩',
      cover: 'https://qq.ugcimg.cn/v1/abc',
      via: 'text',
    })
  })

  it('结构化 ark_data：标题在 fields.title', () => {
    const card = readCard({
      ...OFFICIAL_WECHAT_EXAMPLE,
      content: `[卡片消息] 小程序\n摘要: [QQ小程序]${TITLE}`,
      ark_data: {
        ark_type: 'miniapp',
        ark_name: '小程序',
        prompt: `[QQ小程序]${TITLE}`,
        fields: { title: TITLE, source: '哔哩哔哩', tag: 'QQ小程序', preview: 'https://qq.ugcimg.cn/v1/abc' },
      },
    })
    expect(card).toEqual({ title: TITLE, source: '哔哩哔哩', cover: 'https://qq.ugcimg.cn/v1/abc', via: 'ark' })
  })

  it('原生结构塞进 fields 时，title 是「哔哩哔哩」，视频名在 desc，qqdocurl 是 b23 短链', () => {
    const card = readCard({
      message_type: 3,
      content: '[卡片消息] 小程序\n摘要: [QQ小程序]无穷小亮正式加入《洛克王国：世界》精灵调查团！',
      ark_data: {
        prompt: '[QQ小程序]无穷小亮正式加入《洛克王国：世界》精灵调查团！',
        fields: {
          appid: '1109937557',
          title: '哔哩哔哩',
          desc: '无穷小亮正式加入《洛克王国：世界》精灵调查团！',
          preview: 'https://qq.ugcimg.cn/v1/vd9mc16v/e9vf2tsqr6j29hl2kodb3vahlc',
          url: 'm.q.qq.com/a/s/b11e1a2daccea847961f34dfef596b4d',
          qqdocurl: 'https://b23.tv/2PFeKuq?share_medium=android&share_source=qq&bbid=XUBDA9EB',
        },
      },
    })
    expect(card).toEqual({
      title: '无穷小亮正式加入《洛克王国：世界》精灵调查团！',
      source: '',
      cover: 'https://qq.ugcimg.cn/v1/vd9mc16v/e9vf2tsqr6j29hl2kodb3vahlc',
      ref: { kind: 'short', url: 'https://b23.tv/2PFeKuq' },
      via: 'ark',
    })
  })

  it('只有 QQ 中转页时也能当线索，但必须有 B 站的证据', () => {
    const relay = 'https://m.q.qq.com/a/s/b11e1a2daccea847961f34dfef596b4d'
    expect(readCard({ message_type: 3, content: ' ', ark_data: { ark_type: 'miniapp', fields: { title: '某视频', source: '哔哩哔哩', jump_url: relay } } })).toEqual({
      title: '某视频',
      source: '哔哩哔哩',
      ref: { kind: 'relay', url: relay },
      via: 'ark',
    })
    // 换成别家小程序，同一个中转页就不认
    expect(readCard({ message_type: 3, content: ' ', ark_data: { ark_type: 'miniapp', fields: { title: '某视频', source: '学习助手', jump_url: relay } } })).toBeNull()
  })

  it('卡片被序列化了两遍、地址带着转义，照样找得到', () => {
    const card = readCard({
      message_type: 3,
      ark_data: { ark_type: 'miniapp', prompt: '[QQ小程序]某视频', fields: { title: '某视频', source: '哔哩哔哩', extra: '{"jump_url":"https:\\/\\/b23.tv\\/2PFeKuq"}' } },
    })
    expect(card?.ref).toEqual({ kind: 'short', url: 'https://b23.tv/2PFeKuq' })
    expect(readCard({ message_type: 3, ark_data: '{"ark_type":"miniapp","fields":{"source":"哔哩哔哩","title":"某视频"}}' })).toEqual({
      title: '某视频',
      source: '哔哩哔哩',
      via: 'ark',
    })
  })

  it('光秃秃的 BV 号要有 B 站证据才认', () => {
    expect(readCard({ message_type: 3, ark_data: { fields: { title: '某视频', source: '哔哩哔哩', bvid: 'BV1xx411c7mD' } } })?.ref).toEqual({
      kind: 'bvid',
      bvid: 'BV1xx411c7mD',
    })
    expect(readCard({ message_type: 3, ark_data: { fields: { title: '某视频', source: '学习助手', token: 'BV1xx411c7mD' } } })).toBeNull()
  })

  it('封面挂在 B 站图床上也算证据', () => {
    expect(readCard({ message_type: 3, ark_data: { fields: { title: '某视频', preview: 'https://i0.hdslb.com/bfs/archive/abc.jpg' } } })).toEqual({
      title: '某视频',
      source: '',
      cover: 'https://i0.hdslb.com/bfs/archive/abc.jpg',
      via: 'ark',
    })
  })

  it('标题里提到 bilibili 不算证据', () => {
    expect(readCard({ message_type: 3, ark_data: { fields: { title: 'bilibili macro offline', source: '学习助手' } } })).toBeNull()
  })

  it('普通文本消息不是卡片', () => {
    expect(readCard({ content: '大家早上好呀', message_type: 0, ark_data: null })).toBeNull()
    expect(readCard(null)).toBeNull()
  })
})

describe('readQuotedCard', () => {
  it('被引用的那条是卡片时读出来', () => {
    const quoted = readQuotedCard({
      id: 'ROBOT1.0_zzz',
      content: '这是什么视频',
      message_type: 103,
      msg_elements: [
        { message_type: 3, content: '[卡片消息] 小程序\n摘要: [QQ小程序]某视频', ark_data: { ark_type: 'miniapp', fields: { title: '某视频', source: '哔哩哔哩' } } },
      ],
    })
    expect(quoted).toEqual({ title: '某视频', source: '哔哩哔哩', via: 'quoted-ark' })
  })

  it('没有引用、或引用的不是卡片', () => {
    expect(readQuotedCard({ content: 'x', message_type: 0 })).toBeNull()
    expect(readQuotedCard({ content: 'x', message_type: 103, msg_elements: [{ content: '普通消息' }] })).toBeNull()
  })
})

describe('isCardLike', () => {
  it('带卡片、带引用或正文里有 B 站字样', () => {
    expect(isCardLike(OFFICIAL_WECHAT_EXAMPLE)).toBe(true)
    expect(isCardLike({ content: 'x', message_type: 103, msg_elements: [] })).toBe(true)
    expect(isCardLike({ content: '刚在哔哩哔哩看了个视频', message_type: 0 })).toBe(true)
    expect(isCardLike({ content: '大家早上好呀', message_type: 0, ark_data: null })).toBe(false)
  })
})
