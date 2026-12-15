# Twitter Media Assist Fork

[中文](#中文) | [English](#english)

一个 Chrome/Edge 小扩展，给 X/Twitter 的帖子加个下载按钮，图片、视频、GIF 都能存。这是 [Flkalas/TwitterMediaAssist](https://github.com/Flkalas/TwitterMediaAssist) 的第三方修改版（非官方 Fork），跟原作者和 X Corp. 都没关系。

A small Chrome/Edge extension that adds a download button to X/Twitter posts so you can save images, videos, and GIFs. This is an unofficial fork of [Flkalas/TwitterMediaAssist](https://github.com/Flkalas/TwitterMediaAssist); it isn't the original project and has no affiliation with its author or X Corp.

**Current version / 当前版本:** 3.6.0

## 中文

### 怎么装（Chrome / Edge）

这个扩展现在还没上 Chrome 应用商店，所以要开开发者模式，手动加载。

先确认你用的是 Chrome 或 Edge 116 以上（Firefox 用不了），然后：

1. 去本仓库的 **Releases** 页面下载最新 ZIP，解压到一个固定的文件夹。
2. 看一眼文件夹里有没有 `manifest.json`。如果 ZIP 解开后多套了一层文件夹，就用里面那层。
3. 在地址栏打开 `chrome://extensions`（Edge 用 `edge://extensions`），把右上角的“开发者模式”打开。
4. 点“加载已解压的扩展程序”，选上面那个文件夹。
5. 刷新所有已经打开的 X/Twitter 页面。帖子里有媒体的话，操作栏就会多出一个下载按钮。

**以后更新：** 新版本文件直接覆盖原文件夹，再到 `chrome://extensions` 点一下这个扩展的刷新按钮，最后刷新 X 页面就行。

**顺便说一下：**

- 图片、视频和 GIF 都能下；GIF 帖还能选择转成 GIF，或者保留 MP4。
- 年龄受限或敏感内容得先登录，而且要让页面把媒体加载出来才能下；扩展不会绕过 X 的登录、年龄验证或访问限制。
- 扩展文件夹别随便挪走或删掉；挪了的话，要重新加载一次。

## English

### How to install (Chrome / Edge)

This extension isn't on the Chrome Web Store yet, so you'll need to turn on Developer mode and load it by hand.

You'll need Chrome or Edge 116 or newer (Firefox won't work). Then:

1. Grab the latest ZIP from this repo's **Releases** page and unzip it into a folder you'll keep.
2. Check that `manifest.json` is right inside that folder. If there's an extra folder inside, use the inner one that has `manifest.json`.
3. Open `chrome://extensions` (Edge: `edge://extensions`) and turn on **Developer mode** in the top-right corner.
4. Click **Load unpacked** and pick the folder from step 2.
5. Refresh any open X/Twitter tabs. Posts with media should now show a download button in the action bar.

**Updating:** replace the files in the same folder with the new version, click the reload icon for the extension on `chrome://extensions`, then refresh X.

**A few notes:**

- It can save images, videos, and GIFs. For GIF posts, you can save the converted GIF, keep the MP4, or do both.
- Age-restricted or sensitive posts need you to be logged in and the media actually loaded on the page. The extension doesn't get around X's login, age checks, or access restrictions.
- Don't move or delete the extension folder; if you do, you'll need to load it again.

## Credits & License / 致谢与许可

Based on [Flkalas/TwitterMediaAssist](https://github.com/Flkalas/TwitterMediaAssist), under the MIT License (see `LICENSE`). Unaffiliated with the original author or X Corp.

基于 [Flkalas/TwitterMediaAssist](https://github.com/Flkalas/TwitterMediaAssist)，MIT 许可（见 `LICENSE`），跟原作者和 X Corp. 都没关系。
