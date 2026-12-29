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
    /// This many jumps within <see cref="UnstableWindow"/> readings and the sensor is dropped. A one-off
    /// spike makes two (up, then down), so two of them are forgiven.
    /// </summary>
    internal const int UnstableJumps = 5;

    /// <summary>In readings, not in time: two minutes at the default interval.</summary>
    internal const int UnstableWindow = 120;

    private readonly HashSet<string> _unstableIds = [];   // survives Reset: a floating input stays one
    private readonly List<int> _newlyUnstable = [];
    private IReadOnlyList<SensorInfo> _sensors = [];
    private bool[] _glitchy = [];
    private bool[] _unstable = [];
    private float[] _last = [];
    private int[] _held = [];
    private float[] _previous = [];     // last plausible reading, before any smoothing
    private Queue<long>[] _jumps = [];  // reading numbers of the recent jumps
    private long _reading;

    /// <summary>Columns dropped by the last <see cref="Apply"/>: what they showed before was junk too.</summary>
    public IReadOnlyList<int> NewlyUnstable => _newlyUnstable;

    /// <summary>Call whenever the sensor list changes.</summary>
    public void Reset(IReadOnlyList<SensorInfo> sensors)
    {
        _sensors = sensors;
        _glitchy = sensors.Select(s => s.Glitchy).ToArray();
        _unstable = sensors.Select(s => _unstableIds.Contains(s.Id)).ToArray();
        _previous = Enumerable.Repeat(float.NaN, sensors.Count).ToArray();
        _jumps = sensors.Select(_ => new Queue<long>()).ToArray();
        _newlyUnstable.Clear();
        _last = Enumerable.Repeat(float.NaN, sensors.Count).ToArray();
        _held = new int[sensors.Count];
    }

    public float[] Apply(float[] raw)
    {
        if (raw.Length != _glitchy.Length)
            throw new ArgumentException($"{raw.Length} values for {_glitchy.Length} sensors: call Reset() first", nameof(raw));

        _reading++;
        _newlyUnstable.Clear();
        var row = new float[raw.Length];
        for (var i = 0; i < raw.Length; i++)
        {
            var v = Plausible(raw[i]);
            if (_unstable[i] || BecomesUnstable(i, v))
            {
                row[i] = float.NaN;
                continue;
            }
            if (_glitchy[i] && !float.IsNaN(v))
            {
                var last = _last[i];
                if (!float.IsNaN(last) && Math.Abs(v - last) > MaxJump && _held[i] < MaxHeld)
                {
                    _held[i]++;
                    v = last;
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

    private bool BecomesUnstable(int i, float v)
    {
        if (!_glitchy[i] || float.IsNaN(v) || FollowsCpuDie(_sensors[i].Name)) return false;

        var jumped = Math.Abs(v - _previous[i]) > MaxJump;   // false on the first reading (NaN)
        _previous[i] = v;
        if (!jumped) return false;

        var jumps = _jumps[i];
        jumps.Enqueue(_reading);
        while (_reading - jumps.Peek() >= UnstableWindow) jumps.Dequeue();
        if (jumps.Count < UnstableJumps) return false;

        _unstable[i] = true;
        _unstableIds.Add(_sensors[i].Id);
        _newlyUnstable.Add(i);
        return true;
    }

    /// <summary>Board sensors that relay the CPU's own reading: that one really does jump under bursts of load.</summary>
    internal static bool FollowsCpuDie(string name) =>
        name.Contains("CPU", StringComparison.OrdinalIgnoreCase) ||
        name.Contains("PECI", StringComparison.OrdinalIgnoreCase);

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
