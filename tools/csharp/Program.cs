using System.Reflection;
using System.Text;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;
using Microsoft.CodeAnalysis.Text;

internal static class Program
{
    private const int Missing = -1, Unsupported = -2, Ambiguous = -3;
    private sealed record Unit(int Index, int Scope, string Text);
    private readonly record struct Call(TextSpan Name, int File, TextSpan Target = default);

    private static string Identity(Assembly assembly) =>
        assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()!.InformationalVersion;

    private static int Main()
    {
        // Still stop if the supervising server itself disappears during binding.
        using var deadline = new Timer(_ => Environment.Exit(1), null, TimeSpan.FromMinutes(2), Timeout.InfiniteTimeSpan);
        try
        {
            var compiler = Identity(typeof(CSharpCompilation).Assembly);
            if (compiler != Identity(typeof(Compilation).Assembly)) return 1;
            var units = ReadUnits();
            var results = new List<Call>[units.Length];
            var core = new[] { typeof(object).Assembly, typeof(System.Runtime.CompilerServices.DynamicAttribute).Assembly }
                .Select(a => MetadataReference.CreateFromImage(File.ReadAllBytes(a.Location))).ToArray();
            int total = 0;
            foreach (var group in units.GroupBy(unit => unit.Scope))
                Bind(group, core, results, ref total);

            using var output = new BinaryWriter(Console.OpenStandardOutput());
            output.Write(Encoding.ASCII.GetBytes($"SF2/{compiler}/{Environment.Version}\n"));
            foreach (var calls in results)
            {
                output.Write(calls.Count);
                foreach (var call in calls.OrderBy(c => c.Name.Start).ThenBy(c => c.Name.End))
                {
                    output.Write(call.Name.Start);
                    output.Write(call.Name.End);
                    output.Write(call.File);
                    output.Write(call.Target.Start);
                    output.Write(call.Target.End);
                }
            }
            return 0;
        }
        catch (Exception)
        {
            // Never send exception messages, compiler diagnostics or partial bindings.
            return 1;
        }
    }

    private static Unit[] ReadUnits()
    {
        using var input = new BinaryReader(Console.OpenStandardInput());
        var utf8 = new UTF8Encoding(false, true);
        int count = input.ReadInt32(), total = 0;
        if (count is < 1 or > 5000) throw new InvalidDataException();
        var units = new Unit[count];
        for (int i = 0; i < count; i++)
        {
            int scope = input.ReadInt32(), length = input.ReadInt32();
            if (scope < 0 || scope >= count || length is < 0 or > 524288 ||
                (total += length) > 64 * 1024 * 1024) throw new InvalidDataException();
            var bytes = input.ReadBytes(length);
            if (bytes.Length != length) throw new InvalidDataException();
            units[i] = new Unit(i, scope, utf8.GetString(bytes));
        }
        if (input.BaseStream.ReadByte() != -1) throw new InvalidDataException();
        return units;
    }

    private static void Bind(IEnumerable<Unit> units, MetadataReference[] core, List<Call>[] results, ref int total)
    {
        var options = new CSharpParseOptions(LanguageVersion.CSharp14, DocumentationMode.None);
        var trees = units.ToDictionary(unit => CSharpSyntaxTree.ParseText(unit.Text, options), unit => unit.Index);
        var compilation = CSharpCompilation.Create("Approved", trees.Keys, core,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, concurrentBuild: false,
                metadataReferenceResolver: null, sourceReferenceResolver: null, xmlReferenceResolver: null));

        // Project-defined symbols, partial types and ambient imports can change binding
        // outside this approved group. Don't use compiler error recovery as evidence.
        bool complete = !trees.Keys.Any(tree => tree.GetRoot().ContainsDirectives ||
            tree.GetRoot().DescendantTokens().Any(t => t.IsKind(SyntaxKind.PartialKeyword)) ||
            tree.GetCompilationUnitRoot().Usings.Any(u => u.GlobalKeyword.IsKind(SyntaxKind.GlobalKeyword))) &&
            !compilation.GetDiagnostics().Any(d => d.Severity == DiagnosticSeverity.Error);
        foreach (var (tree, index) in trees)
        {
            var model = compilation.GetSemanticModel(tree);
            var calls = results[index] = new List<Call>();
            var root = tree.GetRoot();
            foreach (var call in root.DescendantNodes().OfType<InvocationExpressionSyntax>())
            {
                var operation = model.GetOperation(call);
                if (operation is INameOfOperation) continue;
                Add(calls, Resolve(model, call, operation, trees, complete), ref total);
            }
            // The ordinary syntax tree omits disabled branches. Parse their text for
            // locations only; never invent project symbols or bind an inactive call.
            if (!root.ContainsDirectives) continue;
            foreach (var trivia in root.DescendantTrivia().Where(t => t.IsKind(SyntaxKind.DisabledTextTrivia)))
            {
                var disabled = CSharpSyntaxTree.ParseText(trivia.ToString(), options).GetRoot();
                foreach (var call in disabled.DescendantNodes().OfType<InvocationExpressionSyntax>())
                {
                    var span = Name(call)?.Identifier.Span ?? call.Expression.Span;
                    if (!span.IsEmpty)
                        Add(calls, new Call(new TextSpan(trivia.SpanStart + span.Start, span.Length), Unsupported), ref total);
                }
            }
        }
    }

    private static void Add(List<Call> calls, Call call, ref int total)
    {
        if (calls.Count >= 4096 || ++total > 262144) throw new InvalidDataException();
        calls.Add(call);
    }

    private static SimpleNameSyntax? Name(InvocationExpressionSyntax call) => call.Expression switch
    {
        SimpleNameSyntax simple => simple,
        MemberAccessExpressionSyntax member => member.Name,
        MemberBindingExpressionSyntax member => member.Name,
        _ => null
    };

    private static Call Resolve(SemanticModel model, InvocationExpressionSyntax call, IOperation? operation,
        Dictionary<SyntaxTree, int> trees, bool complete)
    {
        var name = Name(call);
        if (name is null) return new Call(call.Expression.Span, Unsupported);
        var span = name.Identifier.Span;
        var info = model.GetSymbolInfo(call);
        if (info.CandidateReason == CandidateReason.LateBound || operation is IDynamicInvocationOperation)
            return new Call(span, Unsupported);
        if (info.Symbol is null)
            return new Call(span, info.CandidateSymbols.Length > 1 ? Ambiguous : Missing);
        if (!complete || info.CandidateReason != CandidateReason.None ||
            info.Symbol is not IMethodSymbol { MethodKind: MethodKind.Ordinary, IsAbstract: false,
                IsVirtual: false, IsOverride: false, IsExtern: false } method ||
            operation is not IInvocationOperation invocation ||
            !SymbolEqualityComparer.Default.Equals(method, invocation.TargetMethod) ||
            method.OriginalDefinition.DeclaringSyntaxReferences is not [var reference] ||
            reference.GetSyntax() is not MethodDeclarationSyntax declaration ||
            !trees.TryGetValue(reference.SyntaxTree, out int index))
            return new Call(span, Unsupported);
        return new Call(span, index, declaration.Identifier.Span);
    }
}
