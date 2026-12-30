# vendor/qrcode.mjs

`qrcode-generator` v2.0.4 的单文件 ESM 构建（`dist/qrcode.mjs`），MIT 许可。

## 为什么把库拷进来而不是加进 package.json

这个技能的定位是「装到任何一台机器上就能跑」：用户把 `skills/bili-digest/`
整个目录拷进安装目录就完事，不该再要求他 `npm install`。而 `node_modules`
不在技能目录内，走依赖声明就得依赖宿主项目的安装状态 —— 换台机器、
或者宿主升级清空了 node_modules，扫码登录就静默失效。

库本身零依赖、单文件 52KB，直接随技能走最省事。

## 升级方式

```bash
npm pack qrcode-generator   # 或 npm i qrcode-generator 后从 node_modules 取
cp node_modules/qrcode-generator/dist/qrcode.mjs ./
```

升级后跑一遍 `scripts/QQAgent-B站扫码登录界面自检.mjs` —— 其中有一条断言
「二维码真的渲染出尺寸（不是 0×0）」，接口改名/破坏性变更会当场暴露。

## 用法（见 ../index.js 的 startQrLogin）

```js
import qrcode from './vendor/qrcode.mjs';
const qr = qrcode(0, 'M');     // 0 = 自动选版本，M = 中等纠错（够用且码不太大）
qr.addData(url);
qr.make();
qr.createDataURL(6, 24);       // cellSize=6, margin=24 → 约 132px 可扫
```
