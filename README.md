# PNG Squeeze：截图无损压缩

这是为 [make.fun 截图 PNG 压缩挑战](https://make.fun/bounty/png-squeeze-01-run-20261127)制作的 Node.js 程序。它在保证每个像素的 RGBA 通道完全一致的前提下，尝试把比赛提供的截图编码为更小的 PNG。完全透明像素的 RGB 值也会保留。

## 实现思路

程序根据图像内容尝试灰度、RGB、RGBA 和调色板等可用表示，对多种 PNG 行滤波策略和 zlib 压缩策略进行比较，选取更小的结果。对部分数据再尝试打包在仓库中的 Zopfli WebAssembly 压缩器。输入按实例名称排序，压缩策略不依赖时钟，以保证相同输入产生相同输出。

**范围限制：**这不是通用 PNG 转换器。它读取比赛规定的 1280×720、8 位 RGBA、未滤波的输入 PNG；不保证支持其他尺寸、色彩类型或任意 PNG 输入。

## 运行

需要 Node.js 22.18 或更新的 22.x 版本；无需 `npm install`。从仓库根目录运行：

```bash
node main.ts
```

默认读取 `/input/<实例编号>/image.png`，并写入 `/output/<实例编号>/image.png`。本地运行可通过环境变量指定目录：

```bash
MAKEFUN_INPUT_DIR=/path/to/input \
MAKEFUN_OUTPUT_DIR=/path/to/output \
node main.ts
```

例如输入目录中包含 `i001/image.png` 至 `i008/image.png` 时，结果将分别写入输出目录下对应的 `i001/image.png` 至 `i008/image.png`。

## 测试与验证

从比赛页面下载并解压官方 kit，进入 kit 根目录，用仓库的绝对路径运行：

```bash
# 检查当前 Git 提交的入口、许可和大小等要求
node cli/makefun.mjs check --kit . --repo /path/to/png-squeeze-makefun

# 用 Docker 在练习集运行两次并评分
node cli/makefun.mjs grade-local --kit . --bot /path/to/png-squeeze-makefun --driver docker
```

`grade-local` 使用官方练习集和检查器，验证输出并给出分数；需要 Docker。也可按 kit 的 `RULES.txt` 使用 `--driver process` 在本机运行，但该模式不等同于服务器的容器环境。本项目已有一次 Node 22 的本地 process 测试：8/8 个实例完成，练习分数为 **741,020 / 1,000,000**。这不是线上结果或最终排名；正式数据在截止后生成，运行时间和结果也可能不同。

## 规则注意事项

比赛要求整个仓库不超过 1 MiB，8 张图共享 60 秒运行预算，并要求每次运行输出字节一致。当前版本包含作为依赖打包的 WebAssembly；比赛描述称“仅 JavaScript 或 TypeScript 源码”，对这类打包方式是否允许尚未确认，本地评分通过不代表官方一定接受。仓库的 `source-only` 分支保留了不包含 WebAssembly 的较早版本。

## 许可

项目代码使用 MIT 许可，见 [LICENSE](LICENSE)。打包的 Zopfli 组件使用 Apache 2.0，来源及许可信息见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) 和 [zopfli/LICENSE.md](zopfli/LICENSE.md)。
