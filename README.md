# 骑迹码表

GPS 骑行仪表网页应用。把手机或车机变成一块码表，实时显示车速、里程、骑行时间，并融合地图、天气与小牛电动车云端数据。支持竖屏、横屏与旋转模式，可作为 PWA 安装，也可嵌入 iOS 壳通过热更新升级。

当前版本 v2.27。

## 功能特性

- 两套皮肤：新版 nova 与原版 base，控制台一键切换，默认新版
- 新版 nova：地图整幅铺底，左侧纵向速度轨加右侧四列数据矩阵，底部电量条；横屏与旋转模式把仪表收成左上角仪表簇并垫深色底板
- 原版 base：五种首页样式——环形码表、地图融合、经典卡片、数字座舱、全景 HUD，双击首页空白处循环切换
- 数字座舱：大车速与档位胶囊、0–120 km/h 分段速度带、电量条，竖排仪表加大地图
- 全景 HUD：地图铺满屏幕边缘，底部仪表坞含大车速、滑动刻度尺与文字数据带，参考 CarPlay Ultra 仪表风格
- 地图引擎：填入高德 Key 后启用高德 JS SDK，未填则使用免 Key 的高德瓦片地图
- 实时遥测：车速、里程、骑行时间、最高速度、电量、锁车状态等
- 主车速数字用系统圆体，刻度与时钟用 Orbitron 字体
- 屏幕边框炫光：Siri 风格跑马灯，颜色随车速档位变化，静止时熄灭
- 天气牌：显示当前天气与温度
- 惯导补速：GPS 丢失时用加速度计短时推算车速
- 底部导航坞：跳转高德导航、CarPlay、电话等第三方程序
- 旋转适配：竖屏锁定或横屏时自动把界面转到合适方向
- PWA 安装与 iOS 壳热更新

## 目录结构

```
index.html              主页面，全部前端逻辑与样式
manifest.webmanifest    PWA 清单
icon.png                应用图标
assets/                 应用图标与 CarPlay 图标
vendor/                 本地依赖：Orbitron 字体、Leaflet
server/                 Node 版小牛云端中转服务
  niu-proxy.js          零依赖中转服务，Node 18+
  config.example.json   配置模板，复制为 config.json 后填写
worker/                 Cloudflare Worker 版中转服务
  src/index.js          Worker 入口
  public/index.html     静态托管的网页副本
  wrangler.toml         Worker 配置
  sync-public.sh        把根目录 index.html 同步到 public
```

## 快速开始

### 本地预览

直接用浏览器打开 index.html，或起一个静态服务器。默认以演示数据运行，无需任何密钥即可看到界面与交互。

### 填入高德 Key

编辑 index.html 顶部的配置区：

- `AMAP_KEY`：高德 Web 端 JS API Key，在 lbs.amap.com 控制台创建。填入后自动启用高德 JS SDK 地图
- `AMAP_SECURITY`：高德安全密钥 securityJsCode，开启安全密钥时填写
- 留空则使用免 Key 的高德瓦片地图

### 连接小牛云端

网页通过中转服务读取车辆数据。中转持有小牛账号密码并换取 token，浏览器不直连小牛服务器，账号密码不会进入前端。

- `CLOUD_URL`：中转服务地址，留空表示与本页同源
- `CLOUD_KEY`：中转服务配置了 apiKey 时填写
- `CLOUD_COORD`：车辆定位坐标系，gcj 为国测局坐标，wgs 为原始 GPS

## 中转服务部署

### 方式一：Node 服务

```bash
cp server/config.example.json server/config.json
# 编辑 config.json，填入 account、password、sn，把 mock 改为 false
node server/niu-proxy.js
```

服务默认监听 127.0.0.1:8787，同时托管网页并暴露只读车辆接口。对外提供服务时需显式配置 allowOrigin 与 apiKey。

### 方式二：Cloudflare Worker

```bash
cd worker
npx wrangler@latest secret put NIU_ACCOUNT
npx wrangler@latest secret put NIU_PASSWORD
npx wrangler@latest secret put API_KEY
# 编辑 wrangler.toml 里的变量，把 NIU_MOCK 改为 "false" 并填入 NIU_SN
npm run deploy
```

账号、密码、API Key 属于密钥，用 wrangler secret put 设置，不要写进 wrangler.toml。部署前 sync-public.sh 会把根目录 index.html 同步到 worker/public。

## 配置项一览

| 位置 | 字段 | 说明 |
| --- | --- | --- |
| index.html | AMAP_KEY / AMAP_SECURITY | 高德地图密钥 |
| index.html | CLOUD_URL / CLOUD_KEY / CLOUD_COORD | 中转地址、密钥与坐标系 |
| server/config.json | account / password / sn | 小牛账号、密码、车辆 SN |
| server/config.json | apiKey / allowOrigin | 中转访问密钥与跨源白名单 |
| worker secret | NIU_ACCOUNT / NIU_PASSWORD / API_KEY | Worker 版密钥 |
| worker/wrangler.toml | NIU_MOCK / NIU_SN / NIU_COUNTRY | 模拟开关、车辆 SN、国家码 |

## 隐私与安全

本仓库为脱敏开源版，不含任何服务器地址、账号密码、API Key 与车辆 SN。所有密钥需自行填入。请勿把真实密钥提交到仓库，server/config.json、cloud.conf、CREDENTIALS.md 等已在 .gitignore 中排除。

## 许可

个人项目，按需使用。