# 一段报错能把人带到哪个文件

2026-12-17 · Biscuit 桌面预览版 · Linux x86_64 · Python 3.14.10

把 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 中的原始问题描述交给本地代码检索，检查最靠前的候选文件里有没有后来被修复者修改的文件。在保留到最后的 33 道题中，Biscuit 有 **26 道**能在前三个结果里找到这样的文件，纯 BM25 有 **21 道**。

这里考察的是排查问题的第一步。试验没有调用付费模型、生成或执行补丁，也没有运行 Codex 或 Claude Code。不能把文件命中数解读为 SWE-bench 解题数或完整智能体的胜率。

## 题目和判定

- 使用仓库事先选定的 [45 道难题](../evals/swebench_hard.txt)。其中 [12 道对照题](../evals/swebench_ab12.txt) 用于开发，余下 33 道在选定排序规则之后评分。两组可能来自相同仓库。
- 按每题的 `base_commit` 从 GitHub 取得修复前的源码归档。读取常规源文件，跳过链接与过大文件。临时目录中的源码仅用于静态分析。输入使用问题正文，未拼入测试列表、提示或参考修复。
- [评测程序](../dev/issue-navigation.py) 先保存两种方法的候选列表，再另行计分。计分时读取参考补丁的旧文件路径。第一个命中任意已修改路径的名次即为该题得分依据。新增文件无法从旧源码定位。前 20 名里没有命中，倒数排名按零计算。
- 两种方法使用同一批索引文件及分词规则。BM25 使用正文词频。Biscuit 识别报错行和显式符号，按标题、标识符及正文加权。开发时发现，对长描述继续叠加导入图权重会把通用入口排得过高，因此在长描述中直接按文本证据排序。项目概览与短查询继续使用导入图。

## 留出题结果

| 检索方法 | 首位 | 前 3 | 前 5 | 前 10 | 前 20 | 平均倒数排名 @20 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Biscuit | 16 | 26 | 29 | 31 | 33 | 0.6461 |
| BM25 | 14 | 21 | 21 | 27 | 30 | 0.5396 |

按前三名衡量，20 道两种方法都命中，6 道只有 Biscuit 命中，1 道只有 BM25 命中，另有 6 道两者都错过。样本共来自 8 个仓库，其中 14 道来自 Django。题目分布和规模都限制了外推。

33 道题中有 21 道报告部分索引，全部计入成绩。首次建立地图的耗时中位数为 4.10 秒，随后查询的中位数为 103 毫秒，P95 为 1.26 秒。这里的查询耗时包含再次检查源文件，首次扫描达到时间上限时还可能继续索引。机器负载、文件枚举顺序和依赖版本都会影响结果。

## 其他检查

| 查询集 | 题数 | Biscuit 首位 | Biscuit 前 3 | BM25 首位 | BM25 前 3 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 对照题，参与开发 | 12 | 3 | 8 | 2 | 5 |
| [Biscuit 自身的开发查询](../dev/codemap-cases.json) | 24 | 21 | 24 | 5 | 11 |
| Pydantic 2.14.3 公开定义 | 80 | 80 | 80 | 58 | 76 |
| prompt_toolkit 3.0.53 公开定义 | 80 | 80 | 80 | 52 | 72 |
| Python 3.14.10 asyncio 公开定义 | 80 | 80 | 80 | 63 | 73 |

后三组按 SHA-256 确定顺序，从名称唯一的公开定义里分别抽样。用 Python AST 独立取得文件和行号，240 个定义都能打开正确行。这个检查不覆盖重名符号消歧、复杂构建条件或整项修复能力。

## 复现方法

先按[工作台说明](studio.md)安装用于导航的 Python 依赖。下面的命令在仓库根目录执行。获取公开数据与源码需要网络，运行预测只使用本地材料。评测目录应有约 1 GiB 可用空间，实际用量随版本变化。

```sh
mkdir -p desktop/test-results/navigation
out=desktop/test-results/navigation
python dev/issue-navigation.py fetch --subset hard --archives "$out/archives"
for set in ab12 heldout
do
  PYTHONHASHSEED=0 python dev/issue-navigation.py predict --subset "$set" \
    --archives "$out/archives" --predictions "$out/$set-pred.json"
  python dev/issue-navigation.py score --subset "$set" \
    --predictions "$out/$set-pred.json" --results "$out/$set-score.json"
done
```

本次留出题预测文件 SHA256 为 `763c269b622f0cf7fa8c0e945004cdc2dc4622098ba0aa3994ca53d7d58620e4`。预测文件包含耗时，重新运行应逐题比对排名和源码版本。
