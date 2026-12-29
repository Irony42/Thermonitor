using Thermonitor.Sensors;
using static Thermonitor.Tests.TestData;

namespace Thermonitor.Tests;

public class ReadingFilterTests
{
    [Theory]
    [InlineData(float.NaN, float.NaN)]
    [InlineData(float.PositiveInfinity, float.NaN)]
    [InlineData(-128f, float.NaN)]
    [InlineData(0f, float.NaN)]
    [InlineData(12f, float.NaN)]      // open Super I/O input seen on a real board
    [InlineData(14.9f, float.NaN)]
    [InlineData(15f, 15f)]
    [InlineData(45.5f, 45.5f)]
    [InlineData(124.9f, 124.9f)]
    [InlineData(125f, float.NaN)]
    [InlineData(127f, float.NaN)]
    public void Plausible_keeps_only_real_temperatures(float raw, float expected) =>
        Assert.Equal(expected, ReadingFilter.Plausible(raw));

    [Theory]
    [InlineData("CPU Package", true)]
    [InlineData("P-Core #3", true)]
    [InlineData("Composite Temperature", true)]
    [InlineData("Core #1 Distance to TjMax", false)]
    [InlineData("Warning Temperature", false)]
    [InlineData("Critical Temperature", false)]
    [InlineData("Thermal Limit", false)]
    [InlineData("Temperature Resolution", false)]
    public void IsTemperatureReading_drops_thresholds(string name, bool expected) =>
        Assert.Equal(expected, ReadingFilter.IsTemperatureReading(name));

    [Fact]
    public void One_off_spike_on_a_glitchy_sensor_is_flattened()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("board", glitchy: true)]);

        var seen = new[] { 17f, 115f, 17f }.Select(v => filter.Apply([v], 0)[0]);

        Assert.Equal([17f, 17f, 17f], seen);
    }

    [Fact]
    public void Lasting_jump_is_accepted_after_being_held_three_times()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("board", glitchy: true)]);
        filter.Apply([40f], 0);

        var seen = Enumerable.Range(0, 5).Select(_ => filter.Apply([80f], 0)[0]).ToArray();

        Assert.Equal([40f, 40f, 40f, 80f, 80f], seen);
    }

    [Fact]
    public void Non_glitchy_sensors_follow_fast_changes()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("cpu")]);
        filter.Apply([35f], 0);

        Assert.Equal(90f, filter.Apply([90f], 0)[0]);   // a CPU really does jump under load
    }

    [Fact]
    public void Missing_readings_do_not_reset_the_reference_value()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("board", glitchy: true)]);
        filter.Apply([30f], 0);
        Assert.True(float.IsNaN(filter.Apply([float.NaN], 0)[0]));

        Assert.Equal(30f, filter.Apply([110f], 0)[0]);
    }

    /// <summary>Feeds the readings one by one; returns the index of the one that got the sensor dropped, or -1.</summary>
    private static int DroppedAt(ReadingFilter filter, IEnumerable<float> readings, int intervalMs = 1000)
    {
        var n = 0;
        foreach (var v in readings)
        {
            filter.Apply([v], (long)n * intervalMs);
            if (filter.NewlyUnstable.Count > 0) return n;
            n++;
        }
        return -1;
    }

    private static SensorInfo Board(string? name = null) => Sensor("board", glitchy: true, hwType: "Motherboard", name: name);

    private static ReadingFilter FilterFor(params SensorInfo[] sensors)
    {
        var filter = new ReadingFilter();
        filter.Reset(sensors);
        return filter;
    }

    /// <summary>A sensor that stays five readings at each of two values far apart.</summary>
    private static IEnumerable<float> Bursts(float low, float high) =>
        Enumerable.Range(0, 100).Select(n => n % 10 < 5 ? low : high);

    /// <summary>
    /// One reading per second of "Temperature #5" (AUXTIN2, no probe) on an ASUS PRIME Z790-P WIFI at idle, taken
    /// from the page of version 1.1.0: some jumps are already smoothed out, the raw input jumps more often.
    /// </summary>
    private static readonly float[] FloatingInput =
    [
        102, 108, 108, 108, 108, 83, 83, 83, 83, 83, 83, 83, 115, 115, 115, 115, 17, 17, 17, 19, 19, 19, 22, 17, 17, 17,
        17, 110, 110, 116, 116, 116, 116, 109, 88, 88, 88, 88, 88, 88, 110, 110, 85, 85, 85, 69, 69, 69, 69, 110, 110, 110,
        110, 110, 88, 88, 88, 110, 112, 112, 116, 116, 115, 115, 115, 115, 83, 64, 64, 67, 67, 67, 67, 83, 83, 83, 83, 88,
        82, 82, 82, 82, 82, 82, 86, 86, 86, 88, 109, 109, 109, 116, 116, 115, 115, 115, 115, 110, 110, 88, 88, 88, 108, 108,
        108, 108, 108, 113, 111, 111, 111, 116, 116, 116, 116, 116, 116, 116, 83, 83, 79, 79, 79, 79, 115, 116, 116, 116, 116, 109,
        109, 109, 109, 111, 111, 111, 111, 106, 116, 110, 110, 107, 110, 110, 110, 110, 83, 83, 83, 83, 83, 83, 116,
    ];

    [Theory]
    [InlineData(500)]
    [InlineData(1000)]
    [InlineData(2000)]
    public void Floating_input_recorded_on_a_real_board_is_dropped_for_good(int intervalMs)
    {
        var filter = FilterFor(Board());

        Assert.NotEqual(-1, DroppedAt(filter, FloatingInput, intervalMs));

        Assert.True(float.IsNaN(filter.Apply([36f], 1_000_000)[0]));
        Assert.Empty(filter.NewlyUnstable);   // told once
    }

    [Fact]
    public void Dropped_sensor_stays_dropped_when_the_sensor_list_changes()
    {
        var filter = FilterFor(Board());
        DroppedAt(filter, FloatingInput);

        filter.Reset([Sensor("new"), Board()]);

        Assert.Equal([40f, float.NaN], filter.Apply([40f, 36f], 1_000_000));
    }

    [Fact]
    public void Short_spikes_never_drop_a_sensor()
    {
        var filter = FilterFor(Board());
        var spikes = Enumerable.Range(0, 1000).Select(n => n % 10 < ReadingFilter.MaxHeld ? 110f : 36f).Skip(5);

        Assert.Equal(-1, DroppedAt(filter, spikes));
    }

    [Fact]
    public void Lasting_jumps_spread_over_a_long_time_do_not_drop_a_sensor()
    {
        var slow = Enumerable.Range(0, 1000).Select(n => n % 160 < 80 ? 36f : 80f);   // one jump every 80 s

        Assert.Equal(-1, DroppedAt(FilterFor(Board()), slow));
        Assert.NotEqual(-1, DroppedAt(FilterFor(Board()), slow, intervalMs: 500));   // every 40 s: too many
    }

    [Fact]
    public void Jumps_from_before_the_clock_was_set_back_are_forgotten()
    {
        var filter = FilterFor(Board());
        filter.Apply([36f], 0);
        void Jump(float to, long timeMs)
        {
            for (var n = 0; n <= ReadingFilter.MaxHeld; n++) filter.Apply([to], timeMs + n);
        }

        Jump(80f, 10_000_000);
        Jump(36f, 10_001_000);
        Jump(80f, 1_000);

        Assert.Equal(80f, filter.Apply([80f], 2_000)[0]);
    }

    [Fact]
    public void Steady_heating_and_cooling_does_not_drop_a_sensor()
    {
        var ramp = Enumerable.Range(0, 1000).Select(n => 60f + 40f * MathF.Sin(n / 4f));   // up to 10 °C per reading

        Assert.Equal(-1, DroppedAt(FilterFor(Board()), ramp));
    }

    [Theory]
    [InlineData("CPU Package", true)]
    [InlineData("CPU (PECI)", true)]
    [InlineData("PECI 0 Calibrated", true)]
    [InlineData("SMBus 0", true)]
    [InlineData("Temperature #5", false)]
    [InlineData("VRM MOS", false)]
    public void Board_copy_of_the_cpu_temperature_may_jump(string name, bool kept) =>
        Assert.Equal(kept, DroppedAt(FilterFor(Board(name)), Bursts(40f, 85f)) < 0);

    [Theory]
    [InlineData(42f, 80f, 0, true)]     // follows the CPU, slightly off
    [InlineData(42f, 80f, 1, true)]     // a little late too
    [InlineData(42f, 80f, 3, true)]
    [InlineData(17f, 110f, 0, false)]   // does not follow it
    public void Unnamed_board_sensor_may_jump_where_the_cpu_does(float low, float high, int lag, bool kept)
    {
        var filter = FilterFor(Sensor("cpu"), Board("Temperature #2"));

        var dropped = false;
        for (var n = 0; n < 300; n++)   // the load comes and goes every 15 s
        {
            filter.Apply([n % 30 < 15 ? 40f : 85f, (n + 30 - lag) % 30 < 15 ? low : high], n * 1000);
            dropped |= filter.NewlyUnstable.Count > 0;
        }

        Assert.Equal(kept, !dropped);
    }

    [Fact]
    public void Non_glitchy_sensor_is_never_dropped() =>
        Assert.Equal(-1, DroppedAt(FilterFor(Sensor("cpu")), FloatingInput));

    [Fact]
    public void Apply_rejects_a_row_that_does_not_match_the_sensor_list()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("a")]);

        Assert.Throws<ArgumentException>(() => filter.Apply([1f, 2f], 0));
    }

    [Fact]
    public void Apply_does_not_modify_the_raw_row()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("a")]);
        var raw = new[] { 5f };

        filter.Apply(raw, 0);

        Assert.Equal(5f, raw[0]);
    }
}
