# Resources

Use these names and URLs when generating a picture. Fonts, images, palettes, and effect names match the current implementation. In code, `import { resources } from 'flexlayer'`, then `resources.font('楷体')`, `resources.recommendedFont('寒蝉端黑宋')`, `resources.image('lake')`, `resources.palettes.night`.

## Fonts

Write `font-family="Song"` or `style="font-family:Inter"`. The default is `ChillDuanSans`. The first time a name is used, the font file downloads to `~/.cache/flexlayer/fonts`.

`<font src>` wants a font file (ttf, otf, woff, ttc, otc). A `fonts.googleapis.com` CSS URL is not a font file, and using it fails the download. Google fonts in this catalog already point at files on jsDelivr. Write the name.

`.ttc` and `.otc` are collections with several faces. With no index, face 0 is used. For Source Han and Noto CJK, face 0 is Japanese, so a character that differs between simplified, traditional, and Japanese (such as 复) comes out wrong. Simplified Chinese is `src="SourceHanSans.ttc#2"`. The number after `#` is a zero-based index, not part of the file name.

When both 400 and 700 are registered, the nearest one is used. A family with only one face keeps that face for a bold title. `Symbols` is the icon font. Weight snaps to the nearest hundred from 100 to 700. Write `<span class="material-symbols-outlined">home</span>` and set the weight with `font-weight`. `ChillDuanSans` is a variable font, with a weight axis of about 300 to 800. `glyph()` follows that axis. Omitting `weight` uses 300. A weight outside the axis is clamped to the ends.

When a simplified-Chinese subset has no complete Latin glyphs, missing characters fall back to `ChillDuanSans`. Latin subsets do not contain Han characters.

The Alias column is text you can pass to `font-family`. Those strings are part of the API.

| Name | Aliases | Weights | Coverage | Use | Source |
| --- | --- | --- | --- | --- | --- |
| `ChillDuanSans` | 寒蝉端黑体, 黑体 | variable 300–800 | Simplified Chinese, Latin | Default gothic. Used when `font-family` is omitted | ChillDuanSans |
| `ChillDuanHeiSong` | 宋体, Song, 寒蝉端黑宋 | 400 | Simplified Chinese | Song body text | 寒蝉端黑宋 |
| `ChillKai` | 楷体, Kai, 寒蝉楷体 | 400 | Simplified Chinese | Kai | 寒蝉楷体 |
| `ChillHuoFangSong` | 仿宋, 寒蝉活仿宋 | 400 | Simplified Chinese | Fangsong | 寒蝉活仿宋 |
| `ChillRoundF` | 圆体, 寒蝉全圆体 | 400 | Simplified Chinese | Rounded | 寒蝉全圆体 |
| `Brush` | 书法, 毛笔 | 400 | Simplified Chinese | Calligraphic titles | Ma Shan Zheng |
| `Inter` | | 400, 700 | Latin | English body text | Inter |
| `JetBrainsMono` | jetbrains mono, 等宽 | 400, 700 | Latin | Code and monospace | JetBrains Mono |
| `SpaceMono` | Space Mono | 400, 700 | Latin | Wide geometric monospace | Space Mono |
| `Playfair` | Playfair Display | 400, 700 | Latin | English titles | Playfair Display |
| `Baskerville` | Libre Baskerville | 400, 700 | Latin | English body serif | Libre Baskerville |
| `Oswald` | | 400, 700 | Latin | Condensed titles | Oswald |
| `SpaceGrotesk` | Space Grotesk | 400, 700 | Latin | Geometric sans | Space Grotesk |
| `Cormorant` | Cormorant Garamond | 400, 700 | Latin | Light serif | Cormorant Garamond |
| `Bebas` | Bebas Neue | 400 | Latin | All-caps display | Bebas Neue |
| `Newsreader` | | 400, 700 | Latin | Reading serif | Newsreader |
| `Fraunces` | | 400, 700 | Latin | Soft serif titles | Fraunces |
| `Instrument` | Instrument Serif | 400 | Latin | Display serif | Instrument Serif |
| `AbrilFatface` | Abril Fatface | 400 | Latin | Fat poster serif | Abril Fatface |
| `Cinzel` | | 400, 700 | Latin | Roman inscription capitals | Cinzel |
| `Syne` | | 400, 700 | Latin | Avant-garde geometric titles | Syne |
| `Monoton` | | 400 | Latin | Neon multi-line display | Monoton |
| `GreatVibes` | Great Vibes | 400 | Latin | Flowing script | Great Vibes |
| `STIXTwoMath` | STIX Two Math | 400 | Latin, Greek, math symbols | Formulas only. It has a MATH table. Other fonts cannot set formulas | STIX Two Math |
| `XiaoWei` | 站酷小薇 | 400 | Simplified Chinese | Song-like titles | ZCOOL XiaoWei |
| `KuaiLe` | 站酷快乐体 | 400 | Simplified Chinese | Lively titles | ZCOOL KuaiLe |
| `MaoCao` | 刘建毛草 | 400 | Simplified Chinese | Handwriting | Liu Jian Mao Cao |
| `Symbols` | 图标 | 100–700 | Icons | Icons | Material Symbols Outlined |

```html
<layer width="720" height="360" background="#0c1424" color="#f4ecdf" font-family="Song">
  <layer x="48" y="64">
    <h1 style="font-family:XiaoWei; font-size:96px">春眠不觉晓</h1>
    <p style="font-family:Inter; font-size:28px">Hello</p>
  </layer>
</layer>
```

## Recommended fonts

Pick a Chinese face by tier. 最推荐 comes first. Artistic Latin faces are the 英文 group. Monospace faces are the 等宽 group. In code, `resources.recommendedFonts`. `resources.recommendedFont('寒蝉端黑宋')` returns that group and the name.

`group` and `title` are the strings the API returns. They stay in Chinese because `recommendedFont` looks them up that way. The group `use` values are 优先选用, 常用, and 备选. 黑体, 宋体, 楷体, 仿宋, and 圆体 are the catalog faces above: 寒蝉端黑体, 寒蝉端黑宋, 寒蝉楷体, 寒蝉活仿宋, and 寒蝉全圆体. Writing the category or the family downloads that file. The other names are for choosing a face. You supply the file under the root. `src` can be a relative path or a URL of a font file. None of these files are stored in the package.

| Group | Name | Title you can pass |
| --- | --- | --- |
| 最推荐 | `ChillDuanSans` | 寒蝉端黑体 |
| 最推荐 | `ChillDuanHeiSong` | 寒蝉端黑宋 |
| 推荐 | `ChillCalligraphyChunQiu` | 寒蝉书体·春秋 |
| 推荐 | `ChillLongCangKai` | 寒蝉龙藏楷书 |
| 推荐 | `ChillDINGothic` | 寒蝉德黑体 |
| 推荐 | `ChillGSans` | 寒蝉高黑体 |
| 推荐 | `ChillJinshuSongCC` | 寒蝉锦书宋 CC |
| 推荐 | `ChillKai` | 寒蝉楷体 |
| 推荐 | `ChillKSans` | 寒蝉宽黑体 |
| 推荐 | `ChillHuoSongF` | 寒蝉活宋体·復 |
| 推荐 | `ChillHuoKai` | 寒蝉活楷体 |
| 推荐 | `ChillHuoGothicF` | 寒蝉活黑体·復 |
| 推荐 | `ChillHuoFangSong` | 寒蝉活仿宋 |
| 推荐 | `ChillHuoFangKaiF` | 寒蝉活仿楷·復 |
| 推荐 | `ChillReunion` | 寒蝉团圆体 |
| 推荐 | `ChillRoundF` | 寒蝉全圆体 |
| 推荐 | `ChillRoundM` | 寒蝉半圆体 |
| 推荐 | `ChillRoundGothic` | 寒蝉圆黑体 |
| 推荐 | `ChillZhuo` | 寒蝉手拙体 |
| 推荐 | `ChillInorganic` | 寒蝉无机体 |
| 推荐 | `ChillOrganic` | 寒蝉有机体 |
| 推荐 | `ChillYunmoGothic` | 寒蝉云墨黑 |
| 推荐 | `ChillZhuoKai` | 寒蝉拙楷体 |
| 其他 | `AlimamaShuHeiTi` | 阿里妈妈数黑体 |
| 其他 | `JingNanBoBoHei` | 荆南波波黑体 |
| 其他 | `ZiKuXingQiuFeiYangTi` | 字库星球飞扬体 |
| 其他 | `DouYuZhuiGuangTi` | 斗鱼追光体 |
| 其他 | `XiHuanTi` | 字制区喜脉喜欢体 |
| 其他 | `SlideYouran` | 演示悠然小楷 |
| 其他 | `ZhiMangXing` | 钟齐志莽行书 |
| 其他 | `MaokenFengYaSong` | 猫啃网风雅宋 |
| 其他 | `DymonShouXieTi` | 呆萌手写体 |
| 其他 | `MaoKenTangYuan` | 猫啃网糖圆体 |
| 其他 | `NanxiChuxiaSong` | 南西初夏宋 |
| 其他 | `YEFONTXiaoShiTou` | 也字工厂小石头 |
| 其他 | `QianTuBiFengShouXieTi` | 千图笔锋手写体 |
| 其他 | `WenxinXile` | 文心喜乐体 |
| 其他 | `XuandongKaishu` | 玄冬楷书 |
| 其他 | `JingNanYuanTi` | 荆南圆体 |

```html
<font family="ChillReunion" src="fonts/ChillReunion.ttf" />
```

The 英文 group is for artistic Latin titles. API `use` is 艺术标题. Every name is in the catalog above, so write the name and it downloads. These are Latin-only. Han characters fall back to `ChillDuanSans`. Use them for display sizes, not body text.

| Group | Name | Character | Use |
| --- | --- | --- | --- |
| 英文 | `Playfair` | High-contrast Didone serif | Magazine and editorial titles |
| 英文 | `Fraunces` | Soft, wonky old-style serif | Warm, literary titles |
| 英文 | `Instrument` | Narrow, sharp display serif | Fashion and minimal covers |
| 英文 | `Cormorant` | Light, long-stroke Garamond | Elegant, quiet titles |
| 英文 | `AbrilFatface` | Fat Didone, thick and thin | Bold posters |
| 英文 | `Cinzel` | Roman inscription capitals | Classical, ceremonial titles. Write in capitals |
| 英文 | `Syne` | Wide avant-garde geometric | Art and gallery posters. Use `font-weight:700`. 400 is plain |
| 英文 | `Monoton` | Neon tube lines | Night, music, retro signs. Short words only |
| 英文 | `GreatVibes` | Flowing formal script | Invitations, signatures, romance |

```html
<h1 style="font-family:Playfair; font-size:120px">Spring</h1>
```

The 等宽 group is for Latin monospace. API `use` is 代码. Both names are in the catalog above. `等宽` as a `font-family` is JetBrains Mono. These are Latin-only. Han characters fall back to `ChillDuanSans`.

| Group | Name | Character | Use |
| --- | --- | --- | --- |
| 等宽 | `JetBrainsMono` | Compact coding mono | Code, terminals, tables |
| 等宽 | `SpaceMono` | Wide geometric mono | Technical titles and short labels |

```html
<p style="font-family:JetBrainsMono; font-size:28px">const n = 1</p>
```

Icons use `class="material-symbols-outlined"` and an icon name inside. Set the weight with `font-weight`. When omitted, it follows the surrounding weight. When the size is omitted, it follows the surrounding `font-size`. Set the color in `style`. This is the outlined set.

```html
<div style="display:flex; align-items:center; gap:12px; font-size:40px; color:#f4ecdf">
  <span class="material-symbols-outlined">home</span>
  <span>Home</span>
</div>
```

## Images

A photo, a real object, or a material comes from the asset service, https://nc.fangyitech.com/flex/v1/docs. Copy `items[0].snippet`. Flex Layer only places the URL. `img` `src` can be a relative path, or an https URL that returns image bytes directly.

These three names are samples already registered on `resources.image`. They are not a way to fetch a new picture. Each is about 960 wide.

| Name | Picture | URL |
| --- | --- | --- |
| `lake` | Mountain lake | `https://images.unsplash.com/photo-1500530855697-b586d89ba3ee?auto=format&fit=crop&w=960&q=80` |
| `valley` | Valley | `https://images.unsplash.com/photo-1469474968028-56623f02e42e?auto=format&fit=crop&w=960&q=80` |
| `forest` | Forest | `https://images.unsplash.com/photo-1441974231531-c6227db76b6e?auto=format&fit=crop&w=960&q=80` |

```html
<img src="https://images.unsplash.com/photo-1500530855697-b586d89ba3ee?auto=format&fit=crop&w=960&q=80" style="width:640px; height:360px; object-fit:cover" />
```

Credits are in `resources.images[].credit`. The Unsplash license is whatever that site's terms were at the time.

## Palettes

| Name | Use |
| --- | --- |
| `night` | Ground `#0c1424`, type `#f4ecdf`, accent `#e8b04a` |
| `paper` | Ground `#f4f1ea`, type `#0e1219`, accent `#3ecfc4`, line `#f5c16c` |
| `halving` | Ground `#0f1115`, type `#ffffff`, accent `#f7931a` |

## Effect names

These are attribute values, not tags.

| Attribute | You can write |
| --- | --- |
| `grade` | `lomo`, `matte`, `chrome`, `bleach`, `mono`. Amount and single-parameter overrides follow, as in `lomo 0.8, fade 0.1` |
| `glass` | `clear`, `regular`, `thick`, or `clear, blur 8, tint #fff2` |
| `blend` | `source-over`, `multiply`, `screen`, `overlay`, `soft-light`, `lighten`, `darken` |

`grade` and `grade-mask` are written only on `layer`.

## Extended Bilingual Fonts (Font Recognition Catalog)

| Name | Title | Script | Weights | Category |
| --- | --- | --- | --- | --- |
| `ArmoredMincho` | 装甲明朝体 | cjk | 700 | 宋体 / 明朝 |
| `BaiWuChangKeKe` | 白无常可可体 | cjk | 400, 700 | 书法 / 手写 |
| `BoutiqueBitmap9x9` | 精品点阵体 9×9 | cjk | 400 | 创意展示黑 |
| `ChengRongGuangKai` | 程荣光刻楷 | cjk | 400 | 楷体 |
| `Cubic11` | 俐方体 11 号 (像素) | cjk | 400 | 创意展示黑 |
| `FeiHuaSongTi` | 飞花宋体 | cjk | 400 | 宋体 / 明朝 |
| `HuiwenMincho` | 汇文明朝体 | cjk | 400 | 宋体 / 明朝 |
| `JiYingWenSong` | 极影毁片文宋 | cjk | 400 | 宋体 / 明朝 |
| `JiangxiZhuokai` | 江西拙楷 | cjk | 400 | 楷体 |
| `JingNanJunJun` | 荆南俊俊体 | cjk | 500 | 圆黑体 |
| `KangxiDict` | 康熙字典美化体 | cjk | 400 | 宋体 / 明朝 |
| `LXGWMarkerGothic` | 霞鹜漫黑 | cjk | 500 | 创意展示黑 |
| `LXGWNeoZhiSong` | 霞鹜新致宋 | cjk | 400 | 宋体 / 明朝 |
| `LXGWWenKai` | 霞鹜文楷 | cjk | 300, 400, 500 | 楷体 |
| `MaokenZhuyuanTi` | 猫啃珠圆体 | cjk | 500 | 圆黑体 |
| `MapleMonoCN` | Maple Mono 中文等宽 | cjk | 400, 700 | 现代黑体 |
| `PangMenZhengDaoXiXian` | 庞门正道细线体 | cjk | 300 | 现代黑体 |
| `PingFangGongZi` | 平方公子体 | cjk | 400 | 书法 / 手写 |
| `PingFangMengMengDa` | 平方萌萌哒 | cjk | 500 | 圆黑体 |
| `QingKeHuangYou` | 站酷庆科黄油体 | cjk | 400 | 创意展示黑 |
| `ShangtuDongguan` | 上图东观体 | cjk | 300, 400, 700 | 现代黑体 |
| `SheTuMoDengXiaoFang` | 摄图摩登小方体 | cjk | 700 | 创意展示黑 |
| `SlideYouran` | 演示悠然小楷 | cjk | 400 | 楷体 |
| `SmileySans` | 得意黑 | cjk | 500 | 创意展示黑 |
| `Tiejili` | 铁蒺藜体 | cjk | 600 | 创意展示黑 |
| `XiHuanTi` | 字制区喜脉喜欢体 | cjk | 500 | 圆黑体 |
| `XiaoShiTou` | 也字工厂小石头 | cjk | 400 | 书法 / 手写 |
| `Xiaolai` | 小赖体 | cjk | 400 | 书法 / 手写 |
| `YiShanBeiZhuan` | 峄山碑篆体 | cjk | 400 | 书法 / 手写 |
| `YouSheBiaoTiHei` | 优设标题黑 | cjk | 700 | 创意展示黑 |
| `ZhiMangXing` | 钟齐志莽行书 | cjk | 400 | 书法 / 手写 |
| `ZhuqueFangsong` | 朱雀仿宋 | cjk | 400 | 仿宋体 |
| `ZoomlaMengYa` | 逐浪萌芽字 | cjk | 500 | 圆黑体 |
| `Abel` | Abel | latin | 400 | 窄体无衬线 (Condensed) |
| `Alegreya` | Alegreya | latin | 400, 700 | 经典衬线 (Serif) |
| `AmaticSC` | Amatic SC | latin | 400, 700 | 手写 / 花体 (Script) |
| `AnonymousPro` | Anonymous Pro | latin | 400, 700 | 等宽体 (Monospace) |
| `Antonio` | Antonio | latin | 400, 700 | 窄体无衬线 (Condensed) |
| `Archivo` | Archivo | latin | 400, 700, 900 | 无衬线 (Grotesque) |
| `ArchivoNarrow` | Archivo Narrow | latin | 400, 700 | 窄体无衬线 (Condensed) |
| `Arvo` | Arvo | latin | 400, 700 | 粗衬线 (Slab Serif) |
| `Audiowide` | Audiowide | latin | 400 | 艺术展示字 (Display) |
| `AzeretMono` | Azeret Mono | latin | 400, 700 | 等宽体 (Monospace) |
| `Baloo2` | Baloo 2 | latin | 400, 700, 800 | 圆体无衬线 (Rounded) |
| `Bangers` | Bangers | latin | 400 | 艺术展示字 (Display) |
| `Barlow` | Barlow | latin | 400, 600, 700, 800 | 无衬线 (Grotesque) |
| `BarlowCondensed` | Barlow Condensed | latin | 400, 700 | 窄体无衬线 (Condensed) |
| `Bevan` | Bevan | latin | 400 | 粗衬线 (Slab Serif) |
| `BigShouldersDisplay` | Big Shoulders Display | latin | 400, 700, 900 | 窄体无衬线 (Condensed) |
| `Bitter` | Bitter | latin | 400, 700 | 经典衬线 (Serif) |
| `BodoniModa` | Bodoni Moda | latin | 400, 700, 900 | 现代时尚衬线 (Didone) |
| `Boogaloo` | Boogaloo | latin | 400 | 圆体无衬线 (Rounded) |
| `BreeSerif` | Bree Serif | latin | 400 | 粗衬线 (Slab Serif) |
| `BubblegumSans` | Bubblegum Sans | latin | 400 | 圆体无衬线 (Rounded) |
| `Bungee` | Bungee | latin | 400 | 艺术展示字 (Display) |
| `Cardo` | Cardo | latin | 400, 700 | 经典衬线 (Serif) |
| `Caveat` | Caveat | latin | 400, 700 | 手写 / 花体 (Script) |
| `CinzelDecorative` | Cinzel Decorative | latin | 400, 700 | 现代时尚衬线 (Didone) |
| `Comfortaa` | Comfortaa | latin | 400, 700 | 圆体无衬线 (Rounded) |
| `Cookie` | Cookie | latin | 400 | 手写 / 花体 (Script) |
| `CourierPrime` | Courier Prime | latin | 400, 700 | 等宽体 (Monospace) |
| `Creepster` | Creepster | latin | 400 | 艺术展示字 (Display) |
| `CreteRound` | Crete Round | latin | 400 | 粗衬线 (Slab Serif) |
| `CrimsonPro` | Crimson Pro | latin | 400, 700 | 经典衬线 (Serif) |
| `DMSans` | DM Sans | latin | 400, 700 | 无衬线 (Grotesque) |
| `DMSerifDisplay` | DM Serif Display | latin | 400 | 现代时尚衬线 (Didone) |
| `DancingScript` | Dancing Script | latin | 400, 700 | 手写 / 花体 (Script) |
| `Dosis` | Dosis | latin | 400, 700 | 圆体无衬线 (Rounded) |
| `Enriqueta` | Enriqueta | latin | 400, 700 | 粗衬线 (Slab Serif) |
| `Figtree` | Figtree | latin | 400, 700 | 几何无衬线 (Geometric) |
| `FiraCode` | Fira Code | latin | 400, 700 | 等宽体 (Monospace) |
| `FiraSans` | Fira Sans | latin | 300, 400, 700 | 无衬线 (Grotesque) |
| `Fredoka` | Fredoka | latin | 400, 600, 700 | 圆体无衬线 (Rounded) |
| `GloriaHallelujah` | Gloria Hallelujah | latin | 400 | 手写 / 花体 (Script) |
| `Gruppo` | Gruppo | latin | 400 | 艺术展示字 (Display) |
| `IBMPlexMono` | IBM Plex Mono | latin | 400, 700 | 等宽体 (Monospace) |
| `Inconsolata` | Inconsolata | latin | 400, 700 | 等宽体 (Monospace) |
| `Italiana` | Italiana | latin | 400 | 现代时尚衬线 (Didone) |
| `JosefinSans` | Josefin Sans | latin | 300, 400, 700 | 几何无衬线 (Geometric) |
| `JosefinSlab` | Josefin Slab | latin | 400, 700 | 粗衬线 (Slab Serif) |
| `Jost` | Jost | latin | 400, 700 | 几何无衬线 (Geometric) |
| `Kalam` | Kalam | latin | 400, 700 | 手写 / 花体 (Script) |
| `Karla` | Karla | latin | 400, 700 | 无衬线 (Grotesque) |
| `Lato` | Lato | latin | 300, 400, 700, 900 | 无衬线 (Grotesque) |
| `LeagueGothic` | League Gothic | latin | 400 | 窄体无衬线 (Condensed) |
| `LeagueSpartan` | League Spartan | latin | 400, 700, 900 | 几何无衬线 (Geometric) |
| `LibreCaslonText` | Libre Caslon Text | latin | 400, 700 | 经典衬线 (Serif) |
| `LilitaOne` | Lilita One | latin | 400 | 圆体无衬线 (Rounded) |
| `Lora` | Lora | latin | 400, 700 | 经典衬线 (Serif) |
| `MPLUSRounded1c` | M PLUS Rounded 1c | latin | 400, 700 | 圆体无衬线 (Rounded) |
| `Marcellus` | Marcellus | latin | 400 | 现代时尚衬线 (Didone) |
| `Merriweather` | Merriweather | latin | 400, 700, 900 | 经典衬线 (Serif) |
| `Montserrat` | Montserrat | latin | 300, 400, 700, 900 | 几何无衬线 (Geometric) |
| `Mulish` | Mulish | latin | 400, 700 | 圆体无衬线 (Rounded) |
| `Nunito` | Nunito | latin | 400, 700, 900 | 圆体无衬线 (Rounded) |
| `OldStandardTT` | Old Standard TT | latin | 400, 700 | 经典衬线 (Serif) |
| `Orbitron` | Orbitron | latin | 400, 700, 900 | 艺术展示字 (Display) |
| `Outfit` | Outfit | latin | 300, 400, 700 | 几何无衬线 (Geometric) |
| `PTMono` | PT Mono | latin | 400 | 等宽体 (Monospace) |
| `PTSansNarrow` | PT Sans Narrow | latin | 400, 700 | 窄体无衬线 (Condensed) |
| `Parisienne` | Parisienne | latin | 400 | 手写 / 花体 (Script) |
| `PathwayGothicOne` | Pathway Gothic One | latin | 400 | 窄体无衬线 (Condensed) |
| `PatuaOne` | Patua One | latin | 400 | 粗衬线 (Slab Serif) |
| `PermanentMarker` | Permanent Marker | latin | 400 | 手写 / 花体 (Script) |
| `PlusJakartaSans` | Plus Jakarta Sans | latin | 400, 700, 800 | 无衬线 (Grotesque) |
| `PoiretOne` | Poiret One | latin | 400 | 艺术展示字 (Display) |
| `Poppins` | Poppins | latin | 300, 400, 600, 700, 800 | 几何无衬线 (Geometric) |
| `Prata` | Prata | latin | 400 | 现代时尚衬线 (Didone) |
| `PressStart2P` | Press Start 2P | latin | 400 | 艺术展示字 (Display) |
| `PublicSans` | Public Sans | latin | 400, 700 | 无衬线 (Grotesque) |
| `Quicksand` | Quicksand | latin | 400, 700 | 圆体无衬线 (Rounded) |
| `Raleway` | Raleway | latin | 300, 400, 700, 900 | 几何无衬线 (Geometric) |
| `RedHatDisplay` | Red Hat Display | latin | 400, 700, 900 | 几何无衬线 (Geometric) |
| `Righteous` | Righteous | latin | 400 | 艺术展示字 (Display) |
| `Roboto` | Roboto | latin | 300, 400, 700 | 无衬线 (Grotesque) |
| `RobotoMono` | Roboto Mono | latin | 400, 700 | 等宽体 (Monospace) |
| `RobotoSlab` | Roboto Slab | latin | 300, 400, 700, 900 | 粗衬线 (Slab Serif) |
| `Rokkitt` | Rokkitt | latin | 400, 700 | 粗衬线 (Slab Serif) |
| `RozhaOne` | Rozha One | latin | 400 | 现代时尚衬线 (Didone) |
| `Rubik` | Rubik | latin | 400, 700, 900 | 无衬线 (Grotesque) |
| `Rufina` | Rufina | latin | 400, 700 | 现代时尚衬线 (Didone) |
| `Sacramento` | Sacramento | latin | 400 | 手写 / 花体 (Script) |
| `SairaCondensed` | Saira Condensed | latin | 400, 700 | 窄体无衬线 (Condensed) |
| `Satisfy` | Satisfy | latin | 400 | 手写 / 花体 (Script) |
| `Sen` | Sen | latin | 400, 700 | 几何无衬线 (Geometric) |
| `ShadowsIntoLight` | ShadowsIntoLight | latin | 400 | 手写 / 花体 (Script) |
| `ShareTechMono` | Share Tech Mono | latin | 400 | 等宽体 (Monospace) |
| `Silkscreen` | Silkscreen | latin | 400, 700 | 艺术展示字 (Display) |
| `SixCaps` | Six Caps | latin | 400 | 窄体无衬线 (Condensed) |
| `Sniglet` | Sniglet | latin | 400, 800 | 圆体无衬线 (Rounded) |
| `Sora` | Sora | latin | 400, 700 | 几何无衬线 (Geometric) |
| `SourceCodePro` | Source Code Pro | latin | 400, 700 | 等宽体 (Monospace) |
| `SourceSerif4` | Source Serif 4 | latin | 400, 700 | 经典衬线 (Serif) |
| `SquadaOne` | Squada One | latin | 400 | 窄体无衬线 (Condensed) |
| `StardosStencil` | Stardos Stencil | latin | 400, 700 | 艺术展示字 (Display) |
| `Teko` | Teko | latin | 400, 700 | 窄体无衬线 (Condensed) |
| `Ultra` | Ultra | latin | 400 | 粗衬线 (Slab Serif) |
| `UnifrakturMaguntia` | UnifrakturMaguntia | latin | 400 | 艺术展示字 (Display) |
| `Urbanist` | Urbanist | latin | 400, 700 | 几何无衬线 (Geometric) |
| `Vidaloka` | Vidaloka | latin | 400 | 现代时尚衬线 (Didone) |
| `Vollkorn` | Vollkorn | latin | 400, 700 | 经典衬线 (Serif) |
| `WorkSans` | Work Sans | latin | 300, 400, 700 | 无衬线 (Grotesque) |
| `YanoneKaffeesatz` | Yanone Kaffeesatz | latin | 400, 700 | 窄体无衬线 (Condensed) |
| `Yellowtail` | Yellowtail | latin | 400 | 手写 / 花体 (Script) |
| `YesevaOne` | Yeseva One | latin | 400 | 现代时尚衬线 (Didone) |
| `ZillaSlab` | Zilla Slab | latin | 400, 700 | 粗衬线 (Slab Serif) |
