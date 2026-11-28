using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Text;

// 只读 PE 结构，不加载任何托管代码。
//   axd res <dll> <outDir>      导出内嵌的清单资源（例如 !AvaloniaResources）
//   axd strings <dll> <outFile> 按原始顺序导出 #US（用户字符串）堆

if (args.Length < 3)
{
    Console.WriteLine("usage: axd res <dll> <outDir> | axd strings <dll> <outFile>");
    return 1;
}

var mode = args[0];
var dll = Path.GetFullPath(args[1]);
var target = Path.GetFullPath(args[2]);

using var fs = File.OpenRead(dll);
using var pe = new PEReader(fs);
var md = pe.GetMetadataReader();

if (mode == "res")
{
    Directory.CreateDirectory(target);
    Console.WriteLine($"文件: {Path.GetFileName(dll)}  资源数: {md.ManifestResources.Count}");
    foreach (var handle in md.ManifestResources)
    {
        var res = md.GetManifestResource(handle);
        var name = md.GetString(res.Name);
        if (!res.Implementation.IsNil && res.Implementation.Kind != HandleKind.AssemblyReference)
        {
            Console.WriteLine($"  [跳过] {name}（非内嵌）");
            continue;
        }

        var dir = pe.PEHeaders.CorHeader!.ResourcesDirectory;
        var offset = dir.RelativeVirtualAddress + (int)res.Offset;
        var block = pe.GetSectionData(offset);
        var reader = block.GetReader();
        var length = reader.ReadInt32();
        var bytes = reader.ReadBytes(length);

        var safeName = string.Join("_", name.Split(Path.GetInvalidFileNameChars()));
        var outPath = Path.Combine(target, safeName + ".bin");
        File.WriteAllBytes(outPath, bytes);
        Console.WriteLine($"  {name}  {bytes.Length} 字节  ->  {Path.GetFileName(outPath)}");
    }
    return 0;
}

if (mode == "strings")
{
    var strings = ReadUserStrings(pe);
    File.WriteAllLines(target, strings, new UTF8Encoding(false));
    Console.WriteLine($"{Path.GetFileName(dll)}: {strings.Count} 条字符串 -> {target}");
    return 0;
}

if (mode == "ldstr")
{
    // 通过 IL 里的 ldstr 取用户字符串：句柄来自指令本身，天然正确，
    // 也保留了「同一方法内的书写顺序」——这正是把中文标签配到绑定路径上的依据。
    using var w = new StreamWriter(target, false, new UTF8Encoding(false));
    var count = 0;
    foreach (var tdh in md.TypeDefinitions)
    {
        var td = md.GetTypeDefinition(tdh);
        var typeName = md.GetString(td.Name);
        foreach (var mh in td.GetMethods())
        {
            var mdef = md.GetMethodDefinition(mh);
            if (mdef.RelativeVirtualAddress == 0) continue;

            MethodBodyBlock body;
            try { body = pe.GetMethodBody(mdef.RelativeVirtualAddress); }
            catch { continue; }

            var il = body.GetILBytes();
            if (il is null) continue;

            for (var i = 0; i + 5 <= il.Length; i++)
            {
                if (il[i] != 0x72) continue;
                var token = BitConverter.ToInt32(il, i + 1);
                if ((token & 0x7F000000) != 0x70000000) continue;

                string s;
                try
                {
                    s = md.GetUserString(MetadataTokens.UserStringHandle(token & 0x00FFFFFF));
                }
                catch { continue; }

                if (string.IsNullOrWhiteSpace(s)) continue;
                w.Write(typeName);
                w.Write(" :: ");
                w.WriteLine(s.Replace("\r", " ").Replace("\n", " "));
                count++;
                i += 4;
            }
        }
    }
    Console.WriteLine($"{Path.GetFileName(dll)}: {count} 条 ldstr -> {target}");
    return 0;
}

Console.WriteLine($"未知模式: {mode}");
return 1;

static List<string> ReadUserStrings(PEReader pe)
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
            q += 1; // 末尾 1 字节结束标志，堆内无对齐填充
            if (s.Length is > 0 and < 300) res.Add(s);
        }
    }
    catch
    {
        // 堆解析失败就当没有
    }

    return res;
}
