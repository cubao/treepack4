# 可独立解码的 v4 样例

这份本地工作文件有两次提交。样例使用固定的文件标识 00 到 0f，直接用 Python 的 struct、msgpack 和 zstandard 拼接。生成过程不调用 treepack4。读端可按[文件规范](v4.md)分别打开两个长度，复现追加前后的结果。

| 代 | 可见文件 | 目录页区间 | 根区间 | 尾记录起点 | 有效长度 |
| --- | --- | --- | --- | ---: | ---: |
| 1 | src/a、src/b | [91, 185) | [185, 270) | 270 | 398 |
| 2 | src/a、src/c | [404, 500) | [500, 589) | 589 | 717 |

第一代的 src/a 是带换行的 alpha，位于 [80, 86)。src/b 是带换行的 beta，位于 [86, 91)。第二代复用 src/a，删除 src/b，在 [398, 404) 追加带换行的 gamma，命名为 src/c。两代的用户映射均只有 step 一个字段，取值等于代号。整理后 src/a 和 src/c 的字节不变，src/c 移动到 [86, 92)，尾记录的 previous 变为 0。

完整文件共 717 字节。SHA-256 为 59ad1395a0e620dc25505d480dad70d1c1d45e21998cc6eb8bbcd7ab875a1981。下方使用 Base64，解码前移除换行。

```text
VHJlZVBhY2sAAAAABAAAAAAAAAACAAAAAAECAwQFBgcICQoLDA0ODwAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAABhbHBoYQpiZXRhCii1L/0gVakCAJIAgqFhlQNQBsDEILap
jZzpotkUkoj6PfQtN3w+QnN6/c2vcU4zwKEAtRBgoWKVA1YFwMQg8sgt7N1xgc+YlFkppiWY235r
R34R9uDrCulwIO/xUa0otS/9IExhAgCDpG1ldGGBpHN0ZXABq3BhZ2VzX3N0YXJ0W6R0cmVlkgCB
o3NyY5QCW17EIP8To2UVFu14QJ/qX1G0D8TrG6mcc2heQOcaYsyazcMmVFA0RU5EDQoBAAAAAAAA
AI4BAAAAAAAAAAAAAAAAAAC5AAAAAAAAAFUAAAAAAAAAAAECAwQFBgcICQoLDA0OD4R6F4atX89L
dIjEZDpmEk7UJvs5VMhDgc1XneD2XX7uxR0oitrPNP/9xq3cz6aBHgG5fjea/+eJzGcjapNqsjln
YW1tYQootS/9IFe5AgCSAIKhYZUDUAbAxCC2qY2c6aLZFJKI+j30LTd8PkJzev3Nr3FOM8ChALUQ
YKFjlQPNAY4GwMQgrppjBqIFQXr93RQxbMHQ1eBKmPG+EIZdzmQ5Je4HDOIotS/9IFCBAgCDpG1l
dGGBpHN0ZXACq3BhZ2VzX3N0YXJ0zQGUpHRyZWWSAIGjc3JjlALNAZRgxCBfrAo7EcgqwjNTky1D
yGnwF1RUJ7AG3XM6xhR93T01jFRQNEVORA0KAgAAAAAAAADNAgAAAAAAAA4BAAAAAAAA9AEAAAAA
AABZAAAAAAAAAAABAgMEBQYHCAkKCwwNDg9E4vcjFJQeh6MrW/NIBBUSd5xBarQlHwpbf3REJFng
ToA0dyE4NMLZJY44rmxgj/fwAeVYfTC/UV25WlFRX6zi
```
