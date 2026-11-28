using System.Collections.Immutable;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.Json;

// 用法: sce <dll 或 cipx> [输出json]
// 目标: 不做任何执行, 只看元数据 —— 能不能拿到「插件主界面组件的设置类 + 字段表」

var inputs = new List<string>();
string? outPath = null;
foreach (var a in args)
{
    if (a.EndsWith(".json", StringComparison.OrdinalIgnoreCase)) outPath = a;
    else inputs.Add(a);
}

if (inputs.Count == 0)
{
    Console.WriteLine("usage: sce <dll|cipx|dir> ... [out.json]");
    return;
}

var results = new List<object>();

foreach (var input in Expand(inputs))
{
    try
    {
        results.Add(Analyze(input));
    }
    catch (Exception ex)
    {
        results.Add(new { file = Path.GetFileName(input), error = ex.GetType().Name + ": " + ex.Message });
    }
}

var json = JsonSerializer.Serialize(results, new JsonSerializerOptions
{
    WriteIndented = true,
    Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
});

if (outPath != null)
{
    File.WriteAllText(outPath, json);
    Console.WriteLine($"wrote {outPath} ({results.Count} assemblies)");
}
else
{
    Console.WriteLine(json);
}

// 目录 → 里面所有 dll; .cipx/.zip → 解压到临时目录后取入口 dll 与全部 dll
static IEnumerable<string> Expand(IEnumerable<string> inputs)
{
    foreach (var p in inputs)
    {
        if (Directory.Exists(p))
        {
            foreach (var f in Directory.GetFiles(p, "*", SearchOption.AllDirectories))
            {
                if (f.EndsWith(".dll", StringComparison.OrdinalIgnoreCase) ||
                    f.EndsWith(".cipx", StringComparison.OrdinalIgnoreCase) ||
                    f.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                {
                    foreach (var x in Expand(new[] { f })) yield return x;
                }
            }
            continue;
        }

        var ext = Path.GetExtension(p).ToLowerInvariant();
        if (ext is ".cipx" or ".zip")
        {
            var dir = Path.Combine(Path.GetTempPath(), "sce_" + Guid.NewGuid().ToString("N")[..8]);
            Directory.CreateDirectory(dir);
            try
            {
                System.IO.Compression.ZipFile.ExtractToDirectory(p, dir, true);
            }
            catch
            {
                continue;
            }

            foreach (var f in Directory.GetFiles(dir, "*.dll", SearchOption.AllDirectories))
                yield return f;
            continue;
        }

        if (ext == ".dll") yield return p;
    }
}

static object Analyze(string path)
{
    using var fs = File.OpenRead(path);
    using var pe = new PEReader(fs);
    var md = pe.GetMetadataReader();
    var asmName = md.GetString(md.GetAssemblyDefinition().Name);

    // ── 1. 找所有主界面组件: 基类 = ComponentBase`1<T> ──
    var components = new List<(string Type, string Settings)>();
    var componentGuids = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    var allTypes = new Dictionary<string, TypeDefinitionHandle>(StringComparer.Ordinal);
    var shortHandles = new Dictionary<string, TypeDefinitionHandle>(StringComparer.Ordinal);
    var baseTypesDebug = new List<string>();

    foreach (var h in md.TypeDefinitions)
    {
        var td = md.GetTypeDefinition(h);
        var name = md.GetString(td.Name);
        var ns = md.GetString(td.Namespace);
        var full = string.IsNullOrEmpty(ns) ? name : ns + "." + name;
        if (!allTypes.ContainsKey(full)) allTypes[full] = h;
        if (!shortHandles.ContainsKey(name)) shortHandles[name] = h;
        if (!td.BaseType.IsNil) baseTypesDebug.Add(NameOf(md, td.BaseType));

        if (td.BaseType.IsNil) continue;
        var baseName = NameOf(md, td.BaseType);
        if (baseName.Contains("ComponentBase", StringComparison.Ordinal) && baseName.Contains('<'))
        {
            var inner = baseName[(baseName.IndexOf('<') + 1)..baseName.LastIndexOf('>')];
            components.Add((full, inner));
            var cguid = AttrFirstString(md, td.GetCustomAttributes(), "ComponentInfoAttribute", "ComponentInfo") ?? "";
            if (cguid.Length > 0) componentGuids[cguid.ToLowerInvariant()] = full;
        }
    }

    if (Environment.GetEnvironmentVariable("SCE_DUMP") == "1")
    {
        Console.Error.WriteLine("[dump] types with props>0:");
        foreach (var h in md.TypeDefinitions)
        {
            var td = md.GetTypeDefinition(h);
            var np = td.GetProperties().Count;
            var nf = td.GetFields().Count;
            if (np > 0)
                Console.Error.WriteLine($"  {md.GetString(td.Namespace)}.{md.GetString(td.Name)} props={np} fields={nf}");
        }
    }

    // ── 2. 每个设置类的字段表 ──
    var settingsTypes = new List<object>();
    var fieldKinds = new Dictionary<string, int>();
    var enumNames = new HashSet<string>();

    foreach (var (compType, settingType) in components.DistinctBy(c => c.Settings))
    {
        var shortName = Shorten(settingType);
        var fields = new List<object>();
        TypeDefinitionHandle th;
        var found = allTypes.TryGetValue(settingType, out th) || shortHandles.TryGetValue(shortName, out th);
        if (!found)
        {
            // 设置类不在本程序集里(少见), 只报告名字
            settingsTypes.Add(new
            {
                component = compType,
                settingsType = shortName,
                fields = Array.Empty<object>(),
                note = "settings type not found in this assembly",
            });
            continue;
        }

        var tdForSettings = md.GetTypeDefinition(th);
        var chain = new List<TypeDefinition>();
        {
            var cur = tdForSettings;
            var guard = 0;
            while (guard++ < 8)
            {
                chain.Add(cur);
                if (cur.BaseType.IsNil) break;
                if (cur.BaseType.Kind == HandleKind.TypeDefinition) cur = md.GetTypeDefinition((TypeDefinitionHandle)cur.BaseType);
                else break;
            }
            if (Environment.GetEnvironmentVariable("SCE_DEBUG") == "1")
                Console.Error.WriteLine($"[dbg] {shortName} chain: " + string.Join(" <- ", chain.Select(c => md.GetString(c.Name))) + $" base={NameOf(md, tdForSettings.BaseType)}");
        }
        if (Environment.GetEnvironmentVariable("SCE_DEBUG") == "1")
        {
            Console.Error.WriteLine($"[dbg] {shortName}: ns={md.GetString(tdForSettings.Namespace)} props={tdForSettings.GetProperties().Count} fields={tdForSettings.GetFields().Count} methods={tdForSettings.GetMethods().Count}");
            foreach (var fh in tdForSettings.GetFields())
            {
                var fd = md.GetFieldDefinition(fh);
                Console.Error.WriteLine($"  field {md.GetString(fd.Name)} attrs={fd.Attributes}");
            }
        }
        foreach (var ph in chain.SelectMany(c => c.GetProperties()))
        {
            var pd = md.GetPropertyDefinition(ph);
            var pname = md.GetString(pd.Name);
            var acc = pd.GetAccessors();
            if (acc.Getter.IsNil) continue;

            var getter = md.GetMethodDefinition(acc.Getter);
            if ((getter.Attributes & System.Reflection.MethodAttributes.Static) != 0) continue;
            if ((getter.Attributes & System.Reflection.MethodAttributes.MemberAccessMask) !=
                System.Reflection.MethodAttributes.Public) continue;

            var sig = pd.DecodeSignature(Provider.Instance, null);
            var t = sig.ReturnType;
            var kind = KindOf(md, t, allTypes);
            fieldKinds[kind] = fieldKinds.GetValueOrDefault(kind) + 1;
            if (kind == "enum") enumNames.Add(Shorten(t));

            fields.Add(new
            {
                name = pname,
                jsonName = JsonName(md, ph) ?? pname,
                type = t,
                kind,
                readOnly = acc.Setter.IsNil,
            });
        }

        settingsTypes.Add(new
        {
            component = compType,
            settingsType = shortName,
            fieldCount = fields.Count,
            fields,
        });
    }

    // ── 2.5 枚举取值表 ──
    var enumDefs = new List<object>();
    foreach (var en in enumNames)
    {
        var eh = FindType(md, en);
        if (eh is null) continue;
        enumDefs.Add(new { type = en, members = EnumMembers(md, eh.Value) });
    }

    // ── 3. 中文标签(#US 堆) 与 axaml 资源 ──
    var labels = ReadUserStrings(path, md, pe).Where(s => s.Any(ch => ch >= 0x4E00 && ch <= 0x9FFF)).ToList();
    var axaml = CountAscii(path, ".axaml");

    return new
    {
        file = Path.GetFileName(path),
        assembly = asmName,
        componentCount = components.Count,
        componentGuids,
        components = components.Select(c => new { component = c.Type, settings = c.Settings }),
        settingsTypes,
        fieldKinds,
        enums = enumNames.ToArray(),
        enumDefs,
        labelCount = labels.Count,
        labels = labels.Take(40),
        axamlViews = axaml,
        debugBaseTypes = components.Count == 0 ? baseTypesDebug.Distinct().Take(25).ToArray() : null,
    };
}

static string Sample(IEnumerable<string> xs) => string.Join(" | ", xs.Take(6));

static string Shorten(string t)
{
    var s = t;
    var lt = s.IndexOf('<');
    if (lt > 0) s = s[..lt];
    var dot = s.LastIndexOf('.');
    return dot >= 0 ? s[(dot + 1)..] : s;
}

// 只判断「能不能直接渲染控件」, 不追求语义精确
static string KindOf(MetadataReader md, string t, Dictionary<string, TypeDefinitionHandle> types)
{
    var s = t.TrimEnd('&');
    if (s.EndsWith("[]") || s.Contains("List<") || s.Contains("Dictionary<") || s.Contains("ObservableCollection<"))
        return "collection";
    switch (s)
    {
        case "Boolean": return "bool";
        case "Int32": case "Int64": case "UInt32": case "UInt64": case "Byte": case "Int16":
            return "int";
        case "Single": case "Double": case "Decimal": return "number";
        case "String": return "string";
        case "DateTime": case "DateTimeOffset": return "datetime";
        case "TimeSpan": return "timespan";
        case "Guid": return "guid";
        case "Object": return "object";
    }

    var shortName = Shorten(s);
    if (IsEnum(md, shortName)) return "enum";
    // 常见 BCL 类型: 按短名归一
    switch (shortName)
    {
        case "DateTime": case "DateTimeOffset": return "datetime";
        case "TimeSpan": return "timespan";
        case "Guid": return "guid";
        case "DayOfWeek": case "DayOfWeekEnum": return "enum";
        case "Color": return "color";
        case "Uri": return "string";
    }
    return "complex";
}

static bool IsEnum(MetadataReader md, string shortName)
{
    foreach (var h in md.TypeDefinitions)
    {
        var td = md.GetTypeDefinition(h);
        if (md.GetString(td.Name) != shortName) continue;
        if (td.BaseType.IsNil) return false;
        return NameOf(md, td.BaseType) is "System.Enum" or "Enum";
    }

    return false;
}

static string NameOf(MetadataReader md, EntityHandle h) => h.Kind switch
{
    HandleKind.TypeDefinition => Provider.Instance.GetTypeFromDefinition(md, (TypeDefinitionHandle)h, 0),
    HandleKind.TypeReference => Provider.Instance.GetTypeFromReference(md, (TypeReferenceHandle)h, 0),
    HandleKind.TypeSpecification => Provider.Instance.GetTypeFromSpecification(md, null, (TypeSpecificationHandle)h, 0),
    _ => "?",
};

// ── #US 堆 ──
static List<string> ReadUserStrings(string path, MetadataReader md, PEReader pe)
{
    var res = new List<string>();
    try
    {
        var mdDir = pe.PEHeaders.CorHeader!.MetadataDirectory;
        var sec = pe.GetSectionData(mdDir.RelativeVirtualAddress);
        var blob = sec.GetContent(0, sec.Length).ToArray();

        var verLen = BitConverter.ToUInt32(blob, 12);
        var p = 16 + (int)verLen;
        var nStreams = BitConverter.ToUInt16(blob, p + 2);
        p += 4;
        var usOff = -1;
        var usSize = 0;
        for (var i = 0; i < nStreams; i++)
        {
            var off = BitConverter.ToInt32(blob, p); p += 4;
            var size = BitConverter.ToInt32(blob, p); p += 4;
            var sb = new List<byte>();
            while (blob[p] != 0) { sb.Add(blob[p]); p++; }
            p++;
            p += (4 - (p % 4)) % 4;
            if (Encoding.ASCII.GetString(sb.ToArray()) == "#US") { usOff = off; usSize = size; }
        }

        if (Environment.GetEnvironmentVariable("SCE_DEBUG") == "1")
            Console.Error.WriteLine($"[dbg] #US off={usOff} size={usSize}");
        if (usOff < 0) return res;

        var q = usOff + 1;
        var end = usOff + usSize;
        while (q < end)
        {
            uint len = 0;
            var shift = 0;
            while (true)
            {
                var b = blob[q++];
                len |= (uint)(b & 0x7F) << shift;
                if ((b & 0x80) == 0) break;
                shift += 7;
            }
            if (len == 0) continue;
            var bytes = (int)len - 1;
            if (q + bytes > end) break;
            var s = Encoding.Unicode.GetString(blob, q, bytes);
            q += bytes;
            q += (4 - ((q - usOff) % 4)) % 4;
            if (Environment.GetEnvironmentVariable("SCE_DEBUG") == "1" && res.Count < 8) Console.Error.WriteLine($"  us[{res.Count}] {s}");
            if (s.Length is > 1 and < 200) res.Add(s);
        }
    }
    catch { /* 堆解析失败就当没有 */ }

    return res.Distinct().ToList();
}

static int CountAscii(string path, string needle)
{
    var bytes = File.ReadAllBytes(path);
    var target = Encoding.ASCII.GetBytes(needle);
    var n = 0;
    for (var i = 0; i + target.Length <= bytes.Length; i++)
    {
        var ok = true;
        for (var j = 0; j < target.Length; j++)
            if (bytes[i + j] != target[j]) { ok = false; break; }
        if (ok) n++;
    }

    return n;
}

// ── 属性特性 / 枚举 ──
static string AttrName(MetadataReader md, CustomAttribute ca)
{
    var ctor = ca.Constructor;
    if (ctor.Kind == HandleKind.MemberReference)
    {
        var mr = md.GetMemberReference((MemberReferenceHandle)ctor);
        if (mr.Parent.Kind == HandleKind.TypeReference)
            return md.GetString(md.GetTypeReference((TypeReferenceHandle)mr.Parent).Name);
        if (mr.Parent.Kind == HandleKind.TypeDefinition)
            return md.GetString(md.GetTypeDefinition((TypeDefinitionHandle)mr.Parent).Name);
    }
    else if (ctor.Kind == HandleKind.MethodDefinition)
    {
        var mdh = md.GetMethodDefinition((MethodDefinitionHandle)ctor);
        return md.GetString(md.GetTypeDefinition(mdh.GetDeclaringType()).Name);
    }

    return "";
}

static string? AttrFirstString(MetadataReader md, CustomAttributeHandleCollection attrs, params string[] names)
{
    foreach (var ah in attrs)
    {
        var ca = md.GetCustomAttribute(ah);
        var an = AttrName(md, ca);
        if (!names.Contains(an)) continue;
        try
        {
            var v = ca.DecodeValue(AttrProvider.Instance);
            foreach (var fa in v.FixedArguments)
                if (fa.Value is string sv && sv.Length > 0) return sv;
        }
        catch { }
    }

    return null;
}

static string? JsonName(MetadataReader md, PropertyDefinitionHandle ph)
{
    foreach (var ah in md.GetPropertyDefinition(ph).GetCustomAttributes())
    {
        var ca = md.GetCustomAttribute(ah);
        var an = AttrName(md, ca);
        if (an is "JsonPropertyNameAttribute" or "JsonPropertyName" or "DataMemberAttribute" or "DataMember")
        {
            try
            {
                var v = ca.DecodeValue(AttrProvider.Instance);
                if (v.FixedArguments.Length > 0 && v.FixedArguments[0].Value is string sv && sv.Length > 0)
                    return sv;
            }
            catch { }
        }
    }

    return null;
}

static TypeDefinitionHandle? FindType(MetadataReader md, string shortName)
{
    foreach (var h in md.TypeDefinitions)
        if (md.GetString(md.GetTypeDefinition(h).Name) == shortName) return h;
    return null;
}

static List<object> EnumMembers(MetadataReader md, TypeDefinitionHandle h)
{
    var list = new List<object>();
    foreach (var fh in md.GetTypeDefinition(h).GetFields())
    {
        var fd = md.GetFieldDefinition(fh);
        if ((fd.Attributes & System.Reflection.FieldAttributes.Literal) == 0) continue;
        object? val = null;
        if (!fd.GetDefaultValue().IsNil)
        {
            var c = md.GetConstant(fd.GetDefaultValue());
            var br = md.GetBlobReader(c.Value);
            try
            {
                val = c.TypeCode switch
                {
                    ConstantTypeCode.SByte => br.ReadSByte(),
                    ConstantTypeCode.Byte => br.ReadByte(),
                    ConstantTypeCode.Int16 => br.ReadInt16(),
                    ConstantTypeCode.UInt16 => br.ReadUInt16(),
                    ConstantTypeCode.Int32 => br.ReadInt32(),
                    ConstantTypeCode.UInt32 => br.ReadUInt32(),
                    ConstantTypeCode.Int64 => br.ReadInt64(),
                    ConstantTypeCode.UInt64 => br.ReadUInt64(),
                    _ => null,
                };
            }
            catch { }
        }

        list.Add(new { name = md.GetString(fd.Name), value = val });
    }

    return list;
}

class AttrProvider : ICustomAttributeTypeProvider<string?>
{
    public static readonly AttrProvider Instance = new();
    public string? GetPrimitiveType(PrimitiveTypeCode c) => c.ToString();
    public string? GetSystemType() => "System.Type";
    public string? GetSZArrayType(string? e) => e + "[]";
    public string? GetTypeFromDefinition(MetadataReader r, TypeDefinitionHandle h, byte rk) => Provider.Instance.GetTypeFromDefinition(r, h, rk);
    public string? GetTypeFromReference(MetadataReader r, TypeReferenceHandle h, byte rk) => Provider.Instance.GetTypeFromReference(r, h, rk);
    public string? GetTypeFromSerializedName(string? n) => n;
    public PrimitiveTypeCode GetUnderlyingEnumType(string? t) => PrimitiveTypeCode.Int32;
    public bool IsSystemType(string? t) => t == "System.Type";
}

class Provider : ISignatureTypeProvider<string, object?>
{
    public static readonly Provider Instance = new();

    public string GetArrayType(string e, ArrayShape s) => e + "[]";
    public string GetByReferenceType(string e) => e + "&";
    public string GetFunctionPointerType(MethodSignature<string> s) => "fnptr";
    public string GetGenericInstantiation(string g, ImmutableArray<string> a) => g + "<" + string.Join(",", a) + ">";
    public string GetGenericMethodParameter(object? c, int i) => "!!" + i;
    public string GetGenericTypeParameter(object? c, int i) => "!" + i;
    public string GetModifiedType(string m, string u, bool r) => u;
    public string GetPinnedType(string e) => e;
    public string GetPointerType(string e) => e + "*";
    public string GetPrimitiveType(PrimitiveTypeCode c) => c.ToString();
    public string GetSZArrayType(string e) => e + "[]";

    public string GetTypeFromDefinition(MetadataReader r, TypeDefinitionHandle h, byte rk)
    {
        var td = r.GetTypeDefinition(h);
        var name = r.GetString(td.Name);
        var ns = r.GetString(td.Namespace);
        return string.IsNullOrEmpty(ns) ? name : ns + "." + name;
    }

    public string GetTypeFromReference(MetadataReader r, TypeReferenceHandle h, byte rk)
    {
        var tr = r.GetTypeReference(h);
        var name = r.GetString(tr.Name);
        var ns = r.GetString(tr.Namespace);
        return string.IsNullOrEmpty(ns) ? name : ns + "." + name;
    }

    public string GetTypeFromSpecification(MetadataReader r, object? c, TypeSpecificationHandle h, byte rk)
        => r.GetTypeSpecification(h).DecodeSignature(this, c);
}
