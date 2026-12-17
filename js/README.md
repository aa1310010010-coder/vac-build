# xptv-src

自包含的 XPTV js 源（不依赖任何本地服务）。

| 文件 | 说明 |
|---|---|
| `js/hentaipark.dist.js` | 241 KB，含 Park 运行时 + 13 个站源 + XPTV 契约适配层 |
| `js/hentaipark.dist.js.md5` | 内容校验，必须与 js 同时更新 |

## XPTV 里怎么填

源地址填 **js 的 raw 地址**（不是 .md5）：

```
https://raw.githubusercontent.com/<你的用户名>/xptv-src/main/js/hentaipark.dist.js
```

App 会自己去取同目录的 `hentaipark.dist.js.md5` 校验。

## 改了 js 之后

```sh
md5sum js/hentaipark.dist.js | awk '{print $1}' > js/hentaipark.dist.js.md5
```

## 站源

cam4 / soop / soop 录播 / soop 短视频 / asmrhoney / sinparty / nudecosplay /
danbooru / yandere / risu_realm / character_tavern / 虎之穴 / xhamster
