# 工作底稿

## 一、输入与批次

- runId：fin-beb54772-1
- batchId：batch-beb54772-1
- 原始载荷 SHA-256：7d0fe3a70231ab5729d312ed22e7bc5e30f2286a2f21487e19fa85c9b06b6e8a
- 记录数：30

## 二、清洗与校验

- 校验记录数：30
- 错误：0，警告：0

## 三、勾稽检查逐项结果

- bs-01 流动资产合计 = 货币资金 + 应收款 + 存货：expected=2500 actual=2500 difference=0 tolerance=0 -> PASS
- bs-02 资产总计 = 流动资产合计 + 非流动资产：expected=4000 actual=4000 difference=0 tolerance=0 -> PASS
- bs-03 流动负债合计 = 短期借款 + 应付款：expected=1000 actual=1000 difference=0 tolerance=0 -> PASS
- bs-04 负债合计 = 流动负债合计 + 长期负债：expected=1500 actual=1500 difference=0 tolerance=0 -> PASS
- bs-05 负债和所有者权益 = 负债合计 + 所有者权益合计：expected=4000 actual=4000 difference=0 tolerance=0 -> PASS
- is-01 毛利 = 营业收入 - 营业成本：expected=1200 actual=1200 difference=0 tolerance=0 -> PASS
- is-02 营业利润 = 毛利 - 期间费用：expected=500 actual=500 difference=0 tolerance=0 -> PASS
- is-03 税前利润 = 营业利润 - 利息费用：expected=400 actual=400 difference=0 tolerance=0 -> PASS
- is-04 净利润 = 税前利润 - 所得税：expected=300 actual=300 difference=0 tolerance=0 -> PASS
- is-05 营业收入 - 营业成本 - 期间费用 = 营业利润：expected=3000 actual=3000 difference=0 tolerance=0 -> PASS
- cf-01 现金净变动 = 经营 + 投资 + 筹资现金流：expected=150 actual=150 difference=0 tolerance=0 -> PASS
- cf-02 期末现金 = 期初现金 + 现金净变动：expected=1200 actual=1200 difference=0 tolerance=0 -> PASS
- cf-03 期末现金 = 资产负债表货币资金（跨表勾稽）：expected=1200 actual=1200 difference=0 tolerance=0 -> PASS
- cf-04 所有者权益合计 = 股本 + 留存收益：expected=2500 actual=2500 difference=0 tolerance=0 -> PASS
- cf-05 资产总计 = 负债合计 + 所有者权益合计（跨表勾稽）：expected=4000 actual=4000 difference=0 tolerance=0 -> PASS

## 四、报表产物

- 报表 SHA-256：6773f41053300db744e70e43ffcf40a3f1a0c87a1c436c374fd7190a5f649560
- 报表字节数：1858

## 五、运行环境

- node：v22.23.4
- nodeId：workpaper
- platform：darwin-arm64
- workflowId：run-1
