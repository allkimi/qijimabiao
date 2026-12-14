# 骑迹码表

GPS 骑行仪表网页应用。把手机或车机变成一块码表，实时显示车速、里程、骑行时间，并融合地图、天气与小牛电动车云端数据。支持竖屏、横屏与旋转模式，可作为 PWA 安装，也可嵌入 iOS 壳通过热更新升级。

当前版本 v2.31。

## 功能特性

- 四套界面皮肤：新版 nova、A 标准、B 灵动岛、C 检查器，控制台一键切换，默认新版
- 新版 nova：地图整幅铺底，左侧纵向速度轨加右侧四列数据矩阵，底部电量条；横屏与旋转模式把仪表收成左上角仪表簇并垫深色底板
- A 标准：底部一条停靠胶囊，车速、指标、电量都在里面
- B 灵动岛：车速和天气放在顶部岛里，底部只留指标和电量
- C 检查器：竖屏底部左右分栏，横屏与旋转模式变成左侧竖排侧栏
- 三档材质：通透为真玻璃、镜面为默认深色亮面、实色不含玻璃，在 A/B/C 皮肤下可选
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

复制配置模板并填写账号信息，然后启动 Node 服务：

```bash
cp server/config.example.json server/config.json
# 编辑 config.json，填入 account、password、sn，把 mock 改为 false
node server/niu-proxy.js
```

服务默认监听 127.0.0.1:8787，同时托管网页并暴露只读车辆接口。对外提供服务时需显式配置 allowOrigin 与 apiKey。账号、密码、API Key 属于密钥，不要提交到仓库。

## 配置项一览

| 位置 | 字段 | 说明 |
| --- | --- | --- |
| index.html | AMAP_KEY / AMAP_SECURITY | 高德地图密钥 |
| index.html | CLOUD_URL / CLOUD_KEY / CLOUD_COORD | 中转地址、密钥与坐标系 |
| server/config.json | account / password / sn | 小牛账号、密码、车辆 SN |
| server/config.json | apiKey / allowOrigin | 中转访问密钥与跨源白名单 |
| server/config.json | mock / minInterval / tokenTtl | 模拟开关、请求间隔、token 复用时长 |

## 隐私与安全

本仓库为脱敏开源版，不含任何服务器地址、账号密码、API Key 与车辆 SN。所有密钥需自行填入。请勿把真实密钥提交到仓库，server/config.json、cloud.conf、CREDENTIALS.md 等已在 .gitignore 中排除。

## 许可

个人项目，按需使用。