# 可独立解码的 v4 样例

这份本地工作文件有两次提交。样例使用固定的文件标识 00 到 0f，直接用 Python 的 struct、msgpack 和 zstandard 拼接。生成过程不调用 treepack4。读端可按[文件规范](v4.md)分别打开两个长度，复现追加前后的结果。

| 代 | 可见文件 | 目录页区间 | 根区间 | 尾记录起点 | 有效长度 |
| --- | --- | --- | --- | ---: | ---: |
| 1 | src/a、src/b | [91, 296) | [296, 442) | 442 | 570 |
| 2 | src/a、src/c | [576, 784) | [784, 929) | 929 | 1057 |

第一代的 src/a 是带换行的 alpha，位于 [80, 86)。src/b 是带换行的 beta，位于 [86, 91)。第二代复用 src/a，删除 src/b，在 [570, 576) 追加带换行的 gamma，命名为 src/c。两代的用户映射均只有 step 一个字段，取值等于代号。整理后 src/a 和 src/c 的字节不变，src/c 移动到 [86, 92)，尾记录的 previous 变为 0。

完整文件共 1057 字节。SHA-256 为 993d22dbf4866a7035298eeff28a78f630c6a025b8c623ff42c9740989a402be。下方使用 Base64，解码前移除换行。

```text
VHJlZVBhY2sAAAAABAAAAAAAAAACAAAAAAECAwQFBgcICQoLDA0ODwAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAABhbHBoYQpiZXRhCii1L/1gHQAdBgDCTS0noCdtP/rnpme1
HYO4iKN9BiGOECEure1MKXno8UVxaXNl7+T/UVk3TfSFZxRPA8A7V0L4SNHyN3KPnsHM31WO/Tpv
vJQ1Ky/FjeHLluv+3rU9hQQIxwh4hOggSSsxEZvl4eDvON8wBstrcEvikE8iZHhG8TQQQ7kcQtno
pfQqF7Y/h71pVX16u8lVQU8NW1NWya7N/9gbN3MCD2xpFziIf7M8zgMxoPAJpRtHQjMWB+9KdCwC
AwAAAEVAGJIgjBQotS/9IJZNBADCiB8ksKU5FE3KcKSBwrRXQEAyPTW8uxtJKTNTck4JkSklkRpi
cOIChePwxYehI+IzHS3+SfJMT+4EwKhN5WZzihy6VOeubiupJKuViqmus1XF3FgQxyvbWMf64bgt
jZk6QsHq4sNL2j8B3zQoCAoDbmj4JQH3L3oAvBtGgtwfRigCADZC+HxhM1RQNEVORA0KAQAAAAAA
AAA6AgAAAAAAAAAAAAAAAAAAKAEAAAAAAACSAAAAAAAAAAABAgMEBQYHCAkKCwwNDg/gJSZtCiLa
6NF4ymzmqLyI9lWbpA/jMsPAjcEGASUUPkT01kWxYPvlyapX54tDY3tMS+gGEs5Opd6jkHkJJUiQ
Z2FtbWEKKLUv/WAhADUGAPLNLSeQN20PBe9Es9A8CB9I6T51SEJCpGDf7pRJYo57+osiu7t7D/9v
DoxTesI3i8eBvrXp/0IvKfbtizndhxvdY6W/XH272Sa17h65rVqKmGli/J4ThwjAIdINxBtIJ1F4
kQo5GQiDv+P8bAiYXoCMApNXZFT4ZvE4lOkuqLqsndKrbZG9PXJLDalP3VpypKInjs6hp/Y54vf9
3D1mMNHAFuIBJ/GfzONABAIQXrHwfBxwg1HwvsgHIwMAQIBiw1CBJAgjBSi1L/0gmEUEAIIJISSQ
JeoP/28JsBwcJ8CFg30NUers/3eSJd1FdJVGlhDJ/2XnpUZEcxknpMgfJnwtvXnkdIeJ82ZeAl9T
bx452TLYYMWPdetgq8cqLzdfv9wLQVvR1jG2lp3T7mWVXXVh1mXbGBnYpYohJn0IICM1EFQIUQm8
wChwCmgwSpDzZt4U/VDOKABUUDRFTkQNCgIAAAAAAAAAIQQAAAAAAAC6AQAAAAAAABADAAAAAAAA
kQAAAAAAAAAAAQIDBAUGBwgJCgsMDQ4PKQoa7rzpe3KB8RczpBzIFSjH26BCm+kwt1UZHwVX+NMp
BYx0WPPxgutOToJTAyxvygBqBGB+pGWR1YXe/kxKNw==
```
