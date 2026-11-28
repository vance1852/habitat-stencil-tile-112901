# 湿地图块邻域公式的编译与边界复核

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

格网读取原点为左上角。矩形用左闭右开坐标。格值 null 表示未调查，落在 declaredBounds 外属于已知资料边界。mask 独立给出。devices 中 capacity 包含中心区和跨界依赖实际同时占用的格。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
