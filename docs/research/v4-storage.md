# 从 RRD 和 Lance 看尾部索引、增量更新与压实

2026-12-26 调研，供 v4 讨论。下文区分项目文档、源码行为和对 TreePack 的建议。链接固定到核对过的提交。未运行这些项目的测试，也未测量它们的性能。

## 一次打开要读什么

**RRD 的格式与实现有两处值得区分。** 在 [Rerun 5ef039c 的写端](https://github.com/rerun-io/rerun/blob/5ef039c6cd6206ba8143ad8975e470710c2eb65a/crates/store/re_log_encoding/src/encoder.rs#L166-L177)，结束消息的长度为零。到 [99ed9a2 的格式说明](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/docs/content/data-model/rrd-format.md#L249-L298)，结束消息可携带变长索引 `RrdFooter`，文件末端另有定位表 `StreamFooter`。表的每项占 20 B，记录索引载荷的起点、长度和 xxh32 校验值。最后 12 B 给出标识与项数。

1. 格式允许多个表项。[写端目前使用一项](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/store/re_log_encoding/src/rrd/frames.rs#L247-L257)。[按偏移读取的入口](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/store/re_log_encoding/src/rrd/footer_reader.rs#L31-L110)先验证文件头，再读末尾 32 B，检查索引长度、加法溢出、索引终点是否紧贴定位表，最后读取并校验索引。此处校验的范围仅为索引载荷。
2. 流式消费允许拼接多个 RRD，但[按偏移读取的测试](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/store/re_log_encoding/src/rrd/footer_reader.rs#L402-L411)明确拒绝同一文件直接拼接两次。无尾索引时，[枚举存储单元的入口](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/store/re_log_encoding/src/rrd/footer_reader.rs#L112-L163)可以沿消息头扫描到最后一条完整消息。能抢救部分记录，不能据此认定一组修改全部提交成功。

**Lance 数据文件**以绝对偏移引用数据，尾部的描述符可分别解码，[定长尾记录](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/docs/src/format/file/index.md#L142-L175)占 40 B，指向描述符和位置表。[读取器](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/rust/lance-file/src/reader.rs#L987-L1033)预读一段文件尾，目标范围已包含在内时直接切片。预读量属于实现策略。[RRD 的批量读取器](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/store/re_log_encoding/src/rrd/chunk_reader.rs#L12-L78)会按偏移排序，合并间距不超过 64 KiB 的请求。

**对 v4 的建议**　让最新根和定长定位记录相邻，目录页及文件块各自可定位、可解码。远程端比较精确尾读和稍大尾读，分别记录只列根、再展开一个目录、再预览一个文件的往返数与字节数。不要把预读量或合并阈值固化进格式。

## 一次修改何时可见

[LanceDB 18da38d 锁定](https://github.com/lancedb/lancedb/blob/18da38d346c57844b5e12d6a46ffb970fc35a097/Cargo.lock#L5443-L5446)的底层 Lance 为 `v17.0.0-beta.5`（`1aaaa4a`）。[表的每个版本](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/docs/src/format/table/index.md#L3-L31)有独立的不可变清单，引用构成该快照的文件。删除行可先用[删除向量](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/docs/src/format/table/index.md#L234-L261)表示。[提交协议](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/docs/src/format/table/transaction.md#L13-L54)依赖底层的原子条件创建或重命名，以免两个写端抢到同一个版本。这里的版本发布发生在表层，单个数据文件的尾记录并不提供这项保证。

Lance 还提出[树形片段元数据](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/docs/src/format/table/fragment_metadata.md#L1-L89)。它允许在本版清单中附上相对根的修改，打开时无须顺着历史版本查找。此提交的文档明确标为实验提案，默认仍为扁平清单。

**对 v4 的建议**　把 patch 视为一批编辑。只追加变化的文件、受影响的目录页及其祖先，让新根直接代表整棵树。删除路径时，新目录页省去该项。读者固定在打开时的根，普通查询无须重放历史。第一版可以限制为单写端，并在提交前复核基准版本。

**中断反例**　假设旧尾记录之后已写了 1 GiB 新数据，尚未写下新尾记录就中断。只找最后 64 KiB 会漏掉旧记录，新记录里的上代指针也无从读取。若保持纯追加，需要明确慢速恢复如何找到并验证旧提交，例如分段向前扩大回扫范围，检查候选的绝对位置、提交长度、校验和根索引。若要求中断后仍有界定位，需要另设计可靠的定位点。还要区分正常打开、显式恢复以及已提交内容损坏，避免静默返回过期数据。

## 怎样只搬动仍在用的字节

Rerun 的 [`rrd route`](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/top/rerun/src/commands/rrd/route.rs#L195-L340)在转发消息后记录新的位置与长度，改写清单中对应的列，再生成新尾部。它能保留消息自身的压缩方式，但[仍会序列化消息的外层封装](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/store/re_log_encoding/src/rrd/encoder.rs#L267-L327)。因此要明确逐字节不变的对象是文件载荷，索引可以随位置变化。

LanceDB 区分[合并数据文件](https://github.com/lancedb/lancedb/blob/18da38d346c57844b5e12d6a46ffb970fc35a097/rust/lancedb/src/table/optimize.rs#L278-L292)与[清除旧版本](https://github.com/lancedb/lancedb/blob/18da38d346c57844b5e12d6a46ffb970fc35a097/rust/lancedb/src/table/optimize.rs#L352-L378)。Lance [普通压实](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/docs/src/guide/compaction.md#L100-L117)默认重新编码，按页复制需要满足物理布局等条件。

与 `squash` 更接近的是 [Blob v2 的 pack evacuation](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/docs/src/format/table/blob.md#L316-L346)。只要旧对象仍有一个区间被引用，就无法释放整对象。搬迁时，[合并附近的读请求，大区间走流式复制](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/rust/lance-table-runtime/src/blob/evacuation.rs#L1735-L1805)，[仅写出仍被引用的切片](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/rust/lance-table-runtime/src/blob/evacuation.rs#L1958-L1982)，再[更新引用位置](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/rust/lance-table-runtime/src/blob/evacuation.rs#L456-L476)。其[失败测试](https://github.com/lance-format/lance/blob/1aaaa4a1173883511d534d6d7d028d837b73074f/rust/lance/src/dataset/blob/evacuation/tests.rs#L468-L613)区分写入中断、提交实际成功但返回错误和并发删除。

**对 v4 的建议**　从选定根出发，按存储区间复制可达文件，重建偏移和索引，输出只含一次提交的新包。即使一次读取覆盖了相邻的 A、已删除的 B、C，输出也只能写 A 和 C。若两个条目共享 A，可只搬一次并更新两处引用。默认逐块比较搬迁前后的存储字节，另验解码后的语义。只有用户明确指定新压缩等级时才重压文件。导出不会清除源包或其他副本里的 B。

## 服务目录时如何发现源变化

[rrd-datasets 72e35fe 的 LIBERO 示例](https://github.com/rerun-io/rrd-datasets/blob/72e35fe3508a5eb0258c6ca53fb951dc1ad52e59/examples/libero/libero/catalog.py#L29-L66)把不同层的现有 RRD 按 URI 注册到同一个目录服务，同一层可重新注册替换。这种逻辑组合仍以已生成的文件为输入。[Rerun 的对象存储请求](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/data_flow/re_direct_fetch/src/http.rs#L59-L90)在有可用 ETag 时附带 `If-Match`，[返回 412 或发现版本、总长变化时](https://github.com/rerun-io/rerun/blob/99ed9a2b53b06d32d2f636f00e59bc7e3ca1614f/crates/data_flow/re_direct_fetch/src/http.rs#L148-L245)向上报告源已改变。

**对 v4 的建议**　区分按路径访问和按字节访问。按路径访问可在会话内逐层固定已展示的信息，发现变化即报错。若需以普通归档 URL 响应任意 Range，则同一版本的总长和每个区间的字节都要稳定。若格式允许省略内容校验值，可先遍历目录、固定文件大小和虚拟偏移、生成索引和文件尾，再按需读取未压缩的文件区间。若索引要求填写内容校验值，还需预读文件或复用可信的已有摘要。只在首次访问某层时才扫描的方案，需要消费者理解目录会话，不能直接从上述注册示例推导出透明的单文件接口。
