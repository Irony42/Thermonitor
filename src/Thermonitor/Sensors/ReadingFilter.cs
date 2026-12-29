namespace Thermonitor.Sensors;

/// <summary>
/// Turns raw readings into plottable ones: implausible values become NaN, and on glitchy
/// (board) sensors a sudden jump is held back until it repeats. A board sensor that keeps jumping is
/// an input with no probe wired to it: it is dropped for good, all its readings become NaN.
/// </summary>
/// <remarks>Not thread-safe: one instance per polling loop.</remarks>
internal sealed class ReadingFilter
{
    /// <summary>Nothing inside a running PC is colder; Super I/O chips report 0, 12... on open inputs.</summary>
    internal const float MinPlausible = 15f;

    /// <summary>Super I/O chips report 127 / 128 on open inputs; no component survives this anyway.</summary>
    internal const float MaxPlausible = 125f;

    /// <summary>A board sensor moving more than this in one read is suspect (e.g. 17 -> 115 -> 17 °C).</summary>
    internal const float MaxJump = 25f;

    /// <summary>A suspect jump is accepted once it has been seen this many times in a row, plus one.</summary>
    internal const int MaxHeld = 3;

    /// <summary>
    /// This many lasting jumps within <see cref="UnstableWindowMs"/> and the sensor is dropped. Short spikes
    /// never count: they are flattened before.
    /// </summary>
    internal const int UnstableJumps = 3;

    internal const long UnstableWindowMs = 120_000;

    /// <summary>How far a board's copy of the CPU temperature may be from the CPU's own sensors.</summary>
    internal const float CpuMargin = 15f;

    /// <summary>
    /// Readings of the CPU to compare a jump with. The jump itself is held for <see cref="MaxHeld"/> of them, the
    /// rest lets the board show the CPU's temperature a few readings late.
    /// </summary>
    internal const int CpuReadings = 10;

    private readonly HashSet<string> _unstableIds = [];   // survives Reset: a floating input stays one
    private readonly List<int> _newlyUnstable = [];
    private IReadOnlyList<SensorInfo> _sensors = [];
    private bool[] _glitchy = [];
    private bool[] _unstable = [];
    private float[] _last = [];
    private int[] _held = [];
    private Queue<long>[] _jumps = [];                         // times of the recent lasting jumps
    private int[] _cpu = [];                                   // columns of the CPU's own sensors
    private readonly Queue<(float Min, float Max)> _cpuRange = [];   // one per reading

    /// <summary>Columns dropped by the last <see cref="Apply"/>: what they showed before was junk too.</summary>
    public IReadOnlyList<int> NewlyUnstable => _newlyUnstable;

    /// <summary>Call whenever the sensor list changes.</summary>
    public void Reset(IReadOnlyList<SensorInfo> sensors)
    {
        _sensors = sensors;
        _glitchy = sensors.Select(s => s.Glitchy).ToArray();
        _unstable = sensors.Select(s => _unstableIds.Contains(s.Id)).ToArray();
        _jumps = sensors.Select(_ => new Queue<long>()).ToArray();
        _cpu = Enumerable.Range(0, sensors.Count).Where(i => sensors[i].HwType == "Cpu").ToArray();
        _cpuRange.Clear();
        _newlyUnstable.Clear();
        _last = Enumerable.Repeat(float.NaN, sensors.Count).ToArray();
        _held = new int[sensors.Count];
    }

    public float[] Apply(float[] raw, long timeMs)
    {
        if (raw.Length != _glitchy.Length)
            throw new ArgumentException($"{raw.Length} values for {_glitchy.Length} sensors: call Reset() first", nameof(raw));

        _newlyUnstable.Clear();
        TrackCpu(raw);
        var row = new float[raw.Length];
        for (var i = 0; i < raw.Length; i++)
        {
            var v = Plausible(raw[i]);
            if (_unstable[i]) v = float.NaN;
            if (_glitchy[i] && !float.IsNaN(v))
            {
                var last = _last[i];
                var jumped = Math.Abs(v - last) > MaxJump;   // false on the first reading (NaN)
                if (jumped && _held[i] < MaxHeld)
                {
                    _held[i]++;
                    v = last;
                }
                else if (jumped && BecomesUnstable(i, last, v, timeMs))
                {
                    v = float.NaN;
                }
                else
                {
                    _last[i] = v;
                    _held[i] = 0;
                }
            }
            row[i] = v;
        }
        return row;
    }

    /// <summary>Records a lasting jump of a board sensor; true when it is one too many.</summary>
    private bool BecomesUnstable(int i, float from, float to, long timeMs)
    {
        if (RelaysCpu(_sensors[i].Name) || CpuCouldShow(from, to)) return false;

        var jumps = _jumps[i];
        if (jumps.Count > 0 && timeMs < jumps.Last()) jumps.Clear();   // the clock was set back
        jumps.Enqueue(timeMs);
        while (timeMs - jumps.Peek() > UnstableWindowMs) jumps.Dequeue();
        if (jumps.Count < UnstableJumps) return false;

        _unstable[i] = true;
        _unstableIds.Add(_sensors[i].Id);
        _newlyUnstable.Add(i);
        return true;
    }

    /// <summary>
    /// Board inputs that relay the CPU's own temperature, which really does jump under bursts of load
    /// (PECI on Intel; TSI, read over SMBus, on AMD).
    /// </summary>
    internal static bool RelaysCpu(string name) =>
        name.Contains("CPU", StringComparison.OrdinalIgnoreCase) ||
        name.Contains("PECI", StringComparison.OrdinalIgnoreCase) ||
        name.Contains("SMBus", StringComparison.OrdinalIgnoreCase) ||
        name.Contains("TSI", StringComparison.OrdinalIgnoreCase);

    // On boards LibreHardwareMonitor does not know, the CPU relay is a mere "Temperature #2": a jump between
    // two values the CPU itself has just been showing is not held against the sensor.
    private bool CpuCouldShow(float from, float to)
    {
        var min = _cpuRange.Min(r => r.Min) - CpuMargin;
        var max = _cpuRange.Max(r => r.Max) + CpuMargin;
        return from >= min && from <= max && to >= min && to <= max;
    }

    private void TrackCpu(float[] raw)
    {
        float min = float.PositiveInfinity, max = float.NegativeInfinity;
        foreach (var c in _cpu)
        {
            var v = Plausible(raw[c]);
            if (float.IsNaN(v)) continue;
            min = Math.Min(min, v);
            max = Math.Max(max, v);
        }
        _cpuRange.Enqueue((min, max));   // infinite, so matching nothing, when the CPU gave no reading
        while (_cpuRange.Count > CpuReadings) _cpuRange.Dequeue();
    }

    public static float Plausible(float v) =>
        float.IsFinite(v) && v >= MinPlausible && v < MaxPlausible ? v : float.NaN;

    /// <summary>False for thresholds and derived values that LibreHardwareMonitor lists as temperatures.</summary>
    public static bool IsTemperatureReading(string name) =>
        !name.Contains("TjMax", StringComparison.OrdinalIgnoreCase) &&
        !name.Contains("Warning", StringComparison.OrdinalIgnoreCase) &&
        !name.Contains("Critical", StringComparison.OrdinalIgnoreCase) &&
        !name.Contains("Limit", StringComparison.OrdinalIgnoreCase) &&
        !name.Contains("Resolution", StringComparison.OrdinalIgnoreCase);
}
