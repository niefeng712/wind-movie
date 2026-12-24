import type { AppSettings, MediaItem, VodSource } from '../types/movie';

export const HERO_BANNER_IMAGE = '/src/assets/images/hero_cinema_wind_1798085777962.jpg';

export const BUILTIN_SOURCE_ID = 'wind-curated-open';

export const DEFAULT_SOURCES: VodSource[] = [
  {
    id: BUILTIN_SOURCE_ID,
    name: '風之精选 · 开源影院',
    type: 'builtin',
    url: 'builtin://open-cinema',
    enabled: true,
    useProxy: false,
    priority: 1,
    description: '内置 Blender 与 Mux 公开授权高清 HLS 影片，开箱即播，用于演示多线路切换、续播与片头跳过。',
  },
  {
    id: 'demo-m3u8-playlist',
    name: '公共 HLS 测试流合集',
    type: 'm3u8',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    enabled: true,
    useProxy: false,
    priority: 2,
    description: '标准多码率自适应 M3U8 流，可在源管理中点击「测速」检验实时 HTTP 延迟与清单格式。',
  },
  {
    id: 'sample-maccms-template',
    name: 'MacCMS v10 接口模板',
    type: 'maccms',
    url: 'https://example.com/api.php/provide/vod/',
    enabled: false,
    useProxy: true,
    priority: 3,
    description: '兼容小猫影视 / 苹果CMS 标准 JSON VOD 接口。请编辑为你自己的合法接口地址后启用。',
  },
  {
    id: 'sample-js-rule',
    name: '声明式扩展规则模板',
    type: 'js-rule',
    url: 'https://example.com/rules/sample-vod.json',
    enabled: false,
    useProxy: true,
    priority: 4,
    description: '升级版安全扩展机制：采用声明式 JSON 规则替代不安全的任意 eval 脚本执行，杜绝 XSS 风险。',
    ruleMeta: {
      version: '1.0',
      searchParam: 'wd',
      listPath: '$.list',
      detailPath: '$.list[0]',
      playUrlPattern: 'https://cdn.example.com/{id}/index.m3u8',
    },
  },
];

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  autoNextEpisode: true,
  defaultPlaybackRate: 1,
  defaultSkipIntro: 0,
  defaultSkipOutro: 0,
  preferProxyForRemote: false,
  enableDanmaku: true,
  rememberAspectRatio: 'contain',
};

export const DEFAULT_GENRES: string[] = [
  '动作',
  '喜剧',
  '爱情',
  '科幻',
  '奇幻',
  '悬疑',
  '惊悚',
  '恐怖',
  '剧情',
  '动画',
  '战争',
  '冒险',
  '家庭',
  '古装',
  '犯罪',
  '纪录',
];

export const DECADE_OPTIONS: string[] = ['90年代', '80年代', '70年代', '60年代'];

export function getDynamicYearOptions(): string[] {
  const now = new Date();
  // Starting in December, include the upcoming year automatically
  const maxYear = now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
  const years: string[] = ['全部'];
  for (let y = maxYear; y >= 2000; y -= 1) {
    years.push(String(y));
  }
  return [...years, ...DECADE_OPTIONS];
}

export const CURATED_CATALOG: MediaItem[] = [
  {
    id: 'open-sintel',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '辛特尔：烬羽长路',
    subtitle: 'Sintel',
    category: '奇幻',
    year: 2010,
    region: '荷兰',
    language: '英语',
    rating: 8.8,
    durationLabel: '14 分钟',
    remarks: '4K / 1080P HLS',
    director: 'Colin Levy',
    actors: ['Halina Reijn', 'Thom Hoffman'],
    tags: ['奇幻', '冒险', '开源电影', '多线路'],
    synopsis:
      '年轻的流浪者辛特尔在风雪交加的火山山脊上独自前行，只为寻回曾相依为命的小龙斯卡尔斯。沿途的黄沙、古城与烈焰将她引向一段意想不到的命运真相。',
    posterUrl: '/src/assets/images/poster_sintel_1798085778286.jpg',
    backdropUrl: '/src/assets/images/hero_cinema_wind_1798085777962.jpg',
    accentTone: 'from-amber-900/60 via-stone-900/80 to-zinc-950',
    featured: true,
    lines: [
      {
        id: 'sintel-akamai',
        name: '主线 · Akamai 多码率 HLS',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · 导演剪辑版',
            url: 'https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8',
            durationHint: '14:48',
          },
          {
            id: 'ep-2',
            name: '番外 · 色彩母版测试',
            url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
            durationHint: '09:56',
          },
        ],
      },
      {
        id: 'sintel-backup',
        name: '备线 · Mux 自适应容灾',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · 导演剪辑版',
            url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
            durationHint: '09:56',
          },
          {
            id: 'ep-2',
            name: '番外 · 色彩母版测试',
            url: 'https://test-streams.mux.dev/test_001/stream.m3u8',
            durationHint: '01:00',
          },
        ],
      },
    ],
  },
  {
    id: 'open-tears-of-steel',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '钢铁之泪',
    subtitle: 'Tears of Steel',
    category: '科幻',
    year: 2012,
    region: '荷兰',
    language: '英语',
    rating: 8.5,
    durationLabel: '12 分钟',
    remarks: 'HDR / fMP4',
    director: 'Ian Hubert',
    actors: ['Derek de Lint', 'Sergio Hasselbaink', 'Rogier Schippers'],
    tags: ['科幻', '实拍视效', '反乌托邦', '双线路'],
    synopsis:
      '在阿姆斯特丹的旧桥与霓虹雨夜之中，一群科学家与战士试图重演四十年前决定人类命运的瞬间。记忆、傲慢与机械巨影在雾霭里彼此交错。',
    posterUrl: '/src/assets/images/poster_tears_of_steel_1798085775930.jpg',
    backdropUrl: '/src/assets/images/hero_cinema_wind_1798085777962.jpg',
    accentTone: 'from-slate-800/70 via-zinc-900/85 to-neutral-950',
    featured: true,
    lines: [
      {
        id: 'tos-mux',
        name: '主线 · Mux 字幕测试流',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · 1080P HLS',
            url: 'https://test-streams.mux.dev/tos_ismc/main.m3u8',
            durationHint: '12:14',
          },
        ],
      },
      {
        id: 'tos-unified',
        name: '备线 · Unified fMP4',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · fMP4 高码率',
            url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
            durationHint: '12:14',
          },
        ],
      },
    ],
  },
  {
    id: 'open-big-buck-bunny',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '大雄兔：林间午后',
    subtitle: 'Big Buck Bunny',
    category: '动画',
    year: 2008,
    region: '荷兰',
    language: '无对白',
    rating: 8.4,
    durationLabel: '10 分钟',
    remarks: '1080P 60fps',
    director: 'Sacha Goedegebure',
    actors: ['Blender Studio'],
    tags: ['动画', '喜剧', '自然风光'],
    synopsis:
      '阳光洒满阿尔卑斯松林与野花草甸，温顺的大兔子原本想静静享受春日微风，却屡次被三只捣蛋小动物挑衅，一场充满巧思的森林反击悄然上演。',
    posterUrl: '/src/assets/images/poster_big_buck_1798085778077.jpg',
    backdropUrl: '/src/assets/images/hero_cinema_wind_1798085777962.jpg',
    accentTone: 'from-emerald-900/50 via-stone-900/80 to-zinc-950',
    featured: true,
    lines: [
      {
        id: 'bbb-mux',
        name: '主线 · Mux 1080P ABR',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '第 1 集 · 全片高清',
            url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
            durationHint: '09:56',
          },
          {
            id: 'ep-2',
            name: '第 2 集 · 短片切片',
            url: 'https://test-streams.mux.dev/test_001/stream.m3u8',
            durationHint: '01:00',
          },
        ],
      },
    ],
  },
  {
    id: 'open-cosmos-laundromat',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '星海漫游者',
    subtitle: 'Cosmos Horizon',
    category: '科幻',
    year: 2015,
    region: '荷兰',
    language: '英语',
    rating: 8.7,
    durationLabel: '12 分钟',
    remarks: '杜比全景测试',
    director: 'Mathieu Auvray',
    actors: ['Pierre Bokma', 'Reinout Scholten van Aschat'],
    tags: ['科幻', '哲思', '宇宙'],
    synopsis:
      '暮色海平线之上星尘翻涌，一次意外的邂逅开启了跨越平行时空的荒诞旅程。在风与星光的交界处，每个选择都折射出另一重人生。',
    posterUrl: '/src/assets/images/poster_cosmos_1798085779715.jpg',
    accentTone: 'from-indigo-950/70 via-slate-900/85 to-zinc-950',
    featured: false,
    lines: [
      {
        id: 'cosmos-hls',
        name: '主线 · Adaptive HLS',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · 第一章',
            url: 'https://test-streams.mux.dev/tos_ismc/main.m3u8',
            durationHint: '12:14',
          },
          {
            id: 'ep-2',
            name: '幕后 · 光影测试卷',
            url: 'https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8',
            durationHint: '14:48',
          },
        ],
      },
    ],
  },
  {
    id: 'open-spring',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '风起春山',
    subtitle: 'Spring',
    category: '动画',
    year: 2019,
    region: '荷兰',
    language: '无对白',
    rating: 8.9,
    durationLabel: '8 分钟',
    remarks: '典藏剧场版',
    director: 'Andy Goralczyk',
    actors: ['Blender Studio'],
    tags: ['动画', '奇幻', '治愈', '山野'],
    synopsis:
      '高山峡谷被终年不散的薄雾笼罩，年轻的牧人女孩手提暖灯，带着忠诚的小狗走向云端深处，唤醒沉睡已久的古老灵物与新一季的春风。',
    posterUrl: '/src/assets/images/poster_spring_1798085778774.jpg',
    accentTone: 'from-amber-950/60 via-emerald-950/60 to-zinc-950',
    featured: true,
    lines: [
      {
        id: 'spring-hls',
        name: '主线 · 高码率 HLS',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · 剧场版',
            url: 'https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8',
            durationHint: '14:48',
          },
        ],
      },
      {
        id: 'spring-backup',
        name: '备线 · 流畅兼容线',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · 流畅版',
            url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
            durationHint: '09:56',
          },
        ],
      },
    ],
  },
  {
    id: 'open-elephants-dream',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '迷宫与机械',
    subtitle: 'Elephants Dream',
    category: '电影',
    year: 2006,
    region: '荷兰',
    language: '英语',
    rating: 7.9,
    durationLabel: '11 分钟',
    remarks: '经典修复',
    director: 'Bassam Kurdali',
    actors: ['Tygo Gernandt', 'Cas Jansen'],
    tags: ['实验电影', '悬疑', '经典'],
    synopsis:
      '两名行者深入无边无际的齿轮与廊道之中，一人坚信这座巨构秩序井然，另一人却在轰鸣背后听见了裂缝的声音。',
    accentTone: 'from-zinc-800 via-slate-900 to-neutral-950',
    lines: [
      {
        id: 'ed-hls',
        name: '主线 · HLS 经典修复',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '正片 · 纪念修复版',
            url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
            durationHint: '12:14',
          },
        ],
      },
    ],
  },
  {
    id: 'open-wind-chronicles',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '风的观察笔记',
    subtitle: 'Wind Chronicles',
    category: '剧集',
    year: 2025,
    region: '中国',
    language: '普通话',
    rating: 9.0,
    durationLabel: '3 集全',
    remarks: '更新至 03 集',
    director: '林风',
    actors: ['演示剧集 · 续播测试'],
    tags: ['剧集', '连载', '自动连播'],
    synopsis:
      '专门用于验证连续剧选集正序/倒序切换、片头片尾跳过、自动播放下一集与精确续播功能的演示合集，记录海岛气象站的四季光影。',
    accentTone: 'from-sky-950/70 via-slate-900 to-zinc-950',
    lines: [
      {
        id: 'wc-main',
        name: '主线 · 自适应清晰度',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '第 01 集 · 初风',
            url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
            durationHint: '09:56',
          },
          {
            id: 'ep-2',
            name: '第 02 集 · 暮潮',
            url: 'https://test-streams.mux.dev/tos_ismc/main.m3u8',
            durationHint: '12:14',
          },
          {
            id: 'ep-3',
            name: '第 03 集 · 晴光',
            url: 'https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8',
            durationHint: '14:48',
          },
        ],
      },
      {
        id: 'wc-fast',
        name: '备线 · 极速切片',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '第 01 集 · 初风',
            url: 'https://test-streams.mux.dev/test_001/stream.m3u8',
            durationHint: '01:00',
          },
          {
            id: 'ep-2',
            name: '第 02 集 · 暮潮',
            url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
            durationHint: '09:56',
          },
          {
            id: 'ep-3',
            name: '第 03 集 · 晴光',
            url: 'https://test-streams.mux.dev/tos_ismc/main.m3u8',
            durationHint: '12:14',
          },
        ],
      },
    ],
  },
  {
    id: 'open-night-projector',
    sourceId: BUILTIN_SOURCE_ID,
    sourceName: '風之精选 · 开源影院',
    title: '放映室的最后一场雪',
    subtitle: 'Last Snow in Booth 4',
    category: '纪录片',
    year: 2024,
    region: '日本',
    language: '日语',
    rating: 8.6,
    durationLabel: '2 集全',
    remarks: '已完结',
    director: '佐藤悠',
    actors: ['胶片修复档案'],
    tags: ['纪录片', '胶片', '人文'],
    synopsis:
      '走访几家坚守胶片放映的小镇影院，在齿轮咬合与放映光束微尘间，倾听放映员与老观众关于光影与时间的记忆。',
    accentTone: 'from-amber-950/50 via-stone-900 to-neutral-950',
    lines: [
      {
        id: 'np-hls',
        name: '主线 · 典藏流',
        format: 'hls',
        episodes: [
          {
            id: 'ep-1',
            name: '上集 · 银幕与光尘',
            url: 'https://test-streams.mux.dev/tos_ismc/main.m3u8',
            durationHint: '12:14',
          },
          {
            id: 'ep-2',
            name: '下集 · 末班片尾曲',
            url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
            durationHint: '12:14',
          },
        ],
      },
    ],
  },
];
