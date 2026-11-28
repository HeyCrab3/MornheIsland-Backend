# 组件设置字段提取器（离线工具）

把 ClassIsland 组件（内置 + 插件）的**设置字段表**从程序集里离线读出来，落成
`ci_component_schemas` 集合，供网页端「主页面布局编辑器」生成表单。

这里的东西**不进容器、不进服务启动流程**。线上是纯 Node 容器，跑不了 .NET；
提取在本地跑一次，产出 JSON，再由 `scripts/import_component_schema.ts` 写库。

## 为什么需要它

插件的设置界面在插件自己的 `DLL` 里（Avalonia 编译后的 IL），我们无法在网页端渲染它。
但 ClassIsland 用 `ConfigureFileHelper`（`System.Text.Json`）把这些设置序列化成 JSON，
**键名就是属性名** —— 所以只要知道「组件 GUID → 设置类的公开属性」，就能生成可用的表单，
插件作者一行代码都不用改。

## 目录

| 文件 | 作用 |
| --- | --- |
| `sce/` | C# 项目：读 PE/元数据，找到 `ComponentBase<T>` 的 `T`，导出字段名/类型/枚举/`[JsonPropertyName]` |
| `axd/` | C# 项目：导出 IL 里的 `ldstr` 字符串常量（Avalonia 把界面文字与绑定路径都编译成这个） |
| `ax_labels_all.py` | 扫 `work/pkgs/*.cipx`，按「标签 / 说明 / `Settings.字段名`」三元组给插件字段配中文标签 |
| `ax_labels_app.py` | 同上，但喂的是 **ClassIsland 本体** 的 `ClassIsland.dll`（内置组件不在任何 .cipx 里） |
| `ax_labels_filter.py` | 保守过滤：丢掉「下拉框取值」「按钮文案」「绑定表达式」这类错配出来的假标签 |
| `ax_apply_overrides.py` | 盖人工校正层 `label-overrides.json`（优先级最高） |

## 一次性准备

```powershell
# .NET 8 SDK（sce / axd 都是 net8.0）
dotnet build axd -c Release
dotnet build sce -c Release
```

## 流程

```powershell
$W = "work"          # 中间产物都在这里（已在 .gitignore 中忽略）

# 1) 采集插件包：从 ci_plugins 里把 url 指向的 .cipx 下到 $W\pkgs\
#    没有 url、只有 storedName 的（历史上手动上传的）需要从服务器 PLUGINS_DIR 取

# 2) 提取字段表（内置组件用宿主目录的 ClassIsland.dll）
dotnet run --project sce -c Release -- $W\pkgs "$W\bundle.json"
dotnet run --project sce -c Release -- "C:\path\to\ClassIsland.dll" "$W\bundle-app.json"

# 3) 配中文标签
python ax_labels_all.py  $W\pkgs "$W\bundle.json"     "$W\bundle-labeled.json"
python ax_labels_app.py  "$W\bundle-labeled.json" "C:\path\to\ClassIsland.dll" "$W\bundle-app-labeled.json"
python ax_labels_filter.py "$W\bundle-app-labeled.json" "$W\bundle-filtered.json"
python ax_apply_overrides.py "$W\bundle-filtered.json"  "$W\bundle-final.json"

# 4) 写库（后端仓库根目录执行）
npx tsx scripts/import_component_schema.ts "$W\bundle-final.json"
```

## 已知边界（别当成 bug 去修）

- **标签是推断的，不是声明式**。Avalonia 只留下字符串常量，没有「这个属性对应哪个标签」的
  元信息，所以靠「同一方法里字符串的相邻顺序」猜。标准写法的插件命中 60–80%，
  数据驱动生成界面的（如 AdvancedTimeIsland）极低。宁可没有标签，也不要错的标签 ——
  见 `ax_labels_filter.py` 的过滤规则。
- **`!AvaloniaResources` 里通常没有 XAML 文本**（已编译成 IL），所以「读 axaml 提标签」
  这条路不通。
- 少数插件（如节假日倒计时）的 `[ComponentInfo]` GUID 与设置类属性都读不出来，
  这类组件只能降级成「值驱动 / 原始 JSON 编辑」。
- 字段可能**不进 JSON**（`[JsonIgnore]`、或由别的程序集提供），所以写回一律用
  **PATCH 合并**而不是整对象 PUT，见 `router/console/ci/layout.ts` 的 `child-settings`。
- 枚举取值可能不全，写枚举只允许任意整数。
