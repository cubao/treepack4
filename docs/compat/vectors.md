# 五份可独立解码的小归档

这些输入只含本次构造的文本，不含参考项目的样本或实现。每段 Base64 是完整文件，换行不属于文件内容。可直接用来检查[格式](format.md)和[浏览流程](examples.md)。这里的摘要用于确认取样无误，不要求别的写入器生成完全相同的压缩字节或密文。

| 文件 | 生成方法 | 预期读取结果 |
| --- | --- | --- |
| `one.treepack` | 按 v1 格式手工构造，使用 MessagePack 和 zstd | 空用户元数据，`one.txt` 为 `76 31 0a`，原始内容 3 字节，存储块 12 字节 |
| `browse.treepack` | 参考 Python 写端，v2，分离目录阈值 2 | 见下方共同内容。数据区起点 167，长度 99 |
| `plain3.treepack` | 保留 `browse` 的 Meta 和数据区，改用 v3 头，`flags` 和 `enc_info_len` 均为 0 | 明文 v3。数据区起点 175，长度 99 |
| `pbkdf.treepack` | 参考 Python 写端，v3，PBKDF2 | 加密。数据区起点 246，长度 211 |
| `argon.treepack` | 参考 Python 写端，v3，Argon2id | 加密。数据区起点 246，长度 211 |

后四份解出的用户元数据都是 `{"case":"browse"}`。根下有 `README.md` 和分离目录 `src`。三个文件 `README.md`、`src/a.txt`、`src/b.txt` 分别为 ASCII 文本 `home`、`alpha`、`beta`，均以单个 LF 结尾。两份加密样例只使用公开的测试口令 `demo-only`。

## 如何取出文件

在 treepack4 根目录运行下面的 Python 片段。只需标准库，输出到新建的临时目录。

```python
import base64
import hashlib
import re
import tempfile
from pathlib import Path

text = Path("docs/compat/vectors.md").read_text(encoding="utf-8")
out = Path(tempfile.mkdtemp(prefix="treepack-vectors-"))
items = re.findall(
    r"^### (\w+\.treepack)\n\n(\d+) 字节，SHA-256 为 \x60([a-f0-9]+)\x60。\n\n"
    r"\x60{3}text\n([A-Za-z0-9+/=\n]+)\n\x60{3}$",
    text, re.MULTILINE,
)
assert len(items) == 5
for name, size, digest, encoded in items:
    data = base64.b64decode(encoded.replace("\n", ""), validate=True)
    assert len(data) == int(size) and hashlib.sha256(data).hexdigest() == digest
    (out / name).write_bytes(data)
print(out)
```

## 归档字节

### one.treepack

105 字节，SHA-256 为 `68289fb976fc192bb471b1268972ba6dc3ea8c34301bf5f7c8a42db1a1a9a96c`。

```text
VHJlZVBhY2sAAAAAAAAAAAEAAABFAAAAKLUv/SA84QEAg6RtZXRhgKVpbmRleIGnb25lLnR4
dIKkdHlwZalmaWxlX2Jsb2KlcmFuZ2WSAAyrYmxvYl9sZW5ndGgMKLUv/SADGQAAdjEK
```

### browse.treepack

266 字节，SHA-256 为 `a0f54409c26f3ffce3e15ef72e10a2f5e6b81acc752314d69ea9879ddb19d9b1`。

```text
VHJlZVBhY2sAAAAAAgAAAAAAAACPAAAAKLUv/SCSNQQAgsccJIC5OTNTeFpRQQrXsKgej2gT
Mdr+EtvSyj2iVdUxIEMeEwmKAoqYLx4uSmDGhFRKBc15LV5XQcotWd7YXpDFfcuyqrh3nx9H
KrUAIn+RsdQkbOtwm+kPY0YQ5wwYQ4HAHKbH4i6u9FZIbpM308jB5p0ICgUAWYSRwh1fk1ih
abcFdQZob21lCmFscGhhCmJldGEKKLUv/SB1VQIABASCpWEudHh0hKR0eXBlqWZpbGVfYmxv
YqVyYW5nZZIFC6pjb21wcmVzc2Vkwq1vcmlnaW5hbF9zaXplBqViCxAFAgDAxt1DBQU=
```

### plain3.treepack

274 字节，SHA-256 为 `89201c878a0743601bb38aaa2903c4227a5d3444f4f5299b3d8e807d4ac5c353`。

```text
VHJlZVBhY2sAAAAAAwAAAAAAAAAAAAAAAAAAAI8AAAAotS/9IJI1BACCxxwkgLk5M1N4WlFB
CtewqB6PaBMx2v4S29LKPaJV1TEgQx4TCYoCipgvHi5KYMaEVEoFzXktXldByi1Z3thekMV9
y7KquHefH0cqtQAif5Gx1CRs63Cb6Q9jRhDnDBhDgcAcpsfiLq70VkhukzfTyMHmnQgKBQBZ
hJHCHV+TWKFptwV1BmhvbWUKYWxwaGEKYmV0YQootS/9IHVVAgAEBIKlYS50eHSEpHR5cGWp
ZmlsZV9ibG9ipXJhbmdlkgULqmNvbXByZXNzZWTCrW9yaWdpbmFsX3NpemUGpWILEAUCAMDG
3UMFBQ==
```

### pbkdf.treepack

457 字节，SHA-256 为 `ee9ee2312ee667448c12611c700f6da5777704ce2bbed72bbe7cfa7dcf332a94`。

```text
VHJlZVBhY2sAAAAAAwAAAAAAAAABAAAAKAAAAK4AAAABAQAA2x2bpWcau1wBcp5PStXbkAAA
AAAAAAAAQEIPAAAAAAAgAAAAOyx+44U5D6ryclYnGmiIIIgDeyNa9SRRfAbmjeRoDJ+jIvqJ
9QPCIvmZZuj5xJlXMJqL2q32O2Galw9FkfqHWE+2Xs2Vcq5dWFpZ1UY8yd9Vd3O9BZsoYS1d
VroocQuWBm9UQjM9T6J2im0sR1zfr3ZvpSJ4Ie37H8RaKaiOmFejgFLurv3wuPWZl3zeifrp
M2IOm8qwdUN8O7prwrKxpK92WtFxLcgS5IE7jzXVjQgAjJZ4aX4QNQWq6hND8mxzngt2CARa
RCQ6kS4KukBd4/Ct98gWLFzxz6ZEYTF4XT5xbH+oCNDgLfdLoQW07DlyPyftswE2teiE2p7x
VKjANJOvEWT08pSwF1zruw/ICNrMbLFxmv5gaPRMiPYH2b2ZqCAwHG4Qfsk4UD4dXWG6fL/P
IirzTOLS6XPDvGhUtnyN2dAWr9fUUCeX+oGSCvJDmMEmwJJr+Vbx+jVeRQUSuGtaRquqXQv6
GmNuWoNoroLEgaRKtbuxfNmk5nc55jJdWw==
```

### argon.treepack

457 字节，SHA-256 为 `6758a30159a35e8aeb6a19c04ac2951223b8671fa469c736d2bf23daee3fdbaa`。

```text
VHJlZVBhY2sAAAAAAwAAAAAAAAABAAAAKAAAAK4AAAABAAAAs4UaNceHKgl8L/Gu4dQUsAMA
AAAAgAAAAAAAAAAAAAAgAAAAhCW5TNgAdmX6eAVkH5nQuOi/gt0dc3byhpKWZHSGaw56Bl4q
rxooRQwc0flUgfItrz4N9nVbQU3PfQ9Qk3SqfOJoOENZgrsMyKY1y/6ejG/46pPiWWbpkFpd
jiRGEkfjAAwdDR72+I8NO2+mfKgx5hlM9pptIwrV2I1G8Zuww76oST4hJ2hPzYk/u7UBz8ah
VZaHbr+gtk/k5isR6kpwMhaL8bNJLg5Z2kG0Oq5fCnbArO6z8hPXyHGOh72Gg/NUDl2TaHNE
b69zU0d7d+FDJkHI2OidUN6dfhUekpOX76nTBmv1N7rtNZygQOGz+Bo8SuPUgi16gEnTvtuY
fadS6VZRl16g+X+HdAVb5YeYbHpfbj1YK4RrpofWN9/y70dpyGsoGpfjZmMd3w4CafKSWmnl
hQlOvY2WdBQ9CilDlj6aDyLxXwAJ7e4FU3M6Sg6Ik1JGfxeEXkqe3n/urVRGB5kwYPlQ5Gqh
1l8O5M+DI9hPpVWVfYwrT4fih6QQPQlIBA==
```
