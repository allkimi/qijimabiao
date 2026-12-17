# 骑迹码表

GPS 骑行仪表网页应用。把手机或车机变成一块码表，实时显示车速、里程、骑行时间，并融合地图、天气与小牛电动车云端数据。支持竖屏、横屏与旋转模式，可作为 PWA 安装，也可嵌入 iOS 壳通过热更新升级。

当前版本 v2.44。

## 功能特性

- iOS 27 风格界面：玻璃质感控件、连续圆角边框、屏幕边框炫光，为默认风格
- 五种首页布局，控制台「首页」一键切换：环形码表、地图融合、经典卡片、数字座舱、全景 HUD
- 环形码表：圆形速度环居中，外圈刻度与电量环，配地图牌
- 地图融合：地图整幅铺底，仪表浮于其上
- 经典卡片：左右分栏，地图牌与数据卡并列
- 数字座舱：横向仪表簇配深色底板
- 全景 HUD：大字号车速与关键指标铺满
- 三档材质：通透为真玻璃、镜面为默认深色亮面、实色不含玻璃，控制台「材质」切换
- 地图引擎：高德 JS SDK，填入高德 Key 后启用；加载失败时仅提示，无替代地图
- 地图暗夜/明亮切换：暗夜模式给地图瓦片加滤镜
- 实时遥测：车速、里程、骑行时间、最高速度、电量、锁车状态等
- 全部使用系统字体：数字用系统圆体，界面文字用系统字体，iOS 上即 SF 与苹方，不引第三方字体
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
server/                 Node 版小牛云端中转服务
  niu-proxy.js          零依赖中转服务，Node 18+
  config.example.json   配置模板，复制为 config.json 后填写
```

## 快速开始

### 本地预览

直接用浏览器打开 index.html，或起一个静态服务器。默认以演示数据运行，无需任何密钥即可看到界面与交互。

### 填入高德 Key

编辑 index.html 顶部的配置区：

- `AMAP_KEY`：高德 Web 端 JS API Key，在 lbs.amap.com 控制台创建。填入后启用高德 JS SDK 地图
- `AMAP_SECURITY`：高德安全密钥 securityJsCode，开启安全密钥时填写
- 留空或 SDK 加载失败时地图不可用，仅弹一条提示

### 连接小牛云端

网页通过中转服务读取车辆数据。中转持有小牛账号密码并换取 token，浏览器不直连小牛服务器，账号密码不会进入前端。

- `CLOUD_URL`：中转服务地址，留空表示与本页同源
- `CLOUD_KEY`：中转服务配置了 apiKey 时填写
- `CLOUD_COORD`：车辆定位坐标系，gcj 为国测局坐标，wgs 为原始 GPS

## 中转服务部署

复制配置模板并填写账号信息，然后启动 Node 服务：

```bash
cp server/config.example.json server/config.json
# 编辑 config.json，填入 account、password、sn，把 mock 改为 false
node server/niu-proxy.js
```

服务默认监听 127.0.0.1:8787，同时托管网页并暴露只读车辆接口。对外提供服务时需显式配置 allowOrigin 与 apiKey。账号、密码、API Key 属于密钥，不要提交到仓库。

中转还可选带一个发布下载页：配置 releaseUser / releasePass 后，在 releasePort 默认 80 提供登录下载，证书就位后自动开 httpsPort 默认 443 并把 80 跳转到 443，证书续签后热加载。经 nginx 反代时把 behindProxy 设为 true，TLS 与跳转交给 nginx。下载页文件放在 release/，该目录与 nginx 配置、IPA 包均不在本仓库内。

## 配置项一览

| 位置 | 字段 | 说明 |
| --- | --- | --- |
| index.html | AMAP_KEY / AMAP_SECURITY | 高德地图密钥 |
| index.html | CLOUD_URL / CLOUD_KEY / CLOUD_COORD | 中转地址、密钥与坐标系 |
| server/config.json | account / password / sn | 小牛账号、密码、车辆 SN |
| server/config.json | apiKey / allowOrigin | 中转访问密钥与跨源白名单 |
| server/config.json | mock / minInterval / tokenTtl | 模拟开关、请求间隔、token 复用时长 |
| server/config.json | releaseUser / releasePass | 发布下载页登录账号、密码 |
| server/config.json | releasePort / releaseHost / httpsPort | 发布页 HTTP 端口、监听地址、HTTPS 端口 |
| server/config.json | behindProxy / certDir / acmeDir | nginx 反代开关、证书目录、acme 验证目录 |

## 隐私与安全

本仓库为脱敏开源版，不含任何服务器地址、域名、账号密码、API Key 与车辆 SN。所有密钥需自行填入。请勿把真实密钥提交到仓库，server/config.json、server/nginx*.conf、cloud.conf、CREDENTIALS.md、release/、backup/、*.ipa 等已在 .gitignore 中排除。

## 许可

个人项目，按需使用。