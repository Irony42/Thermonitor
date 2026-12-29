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

        var seen = new[] { 17f, 115f, 17f }.Select(v => filter.Apply([v])[0]);

        Assert.Equal([17f, 17f, 17f], seen);
    }

    [Fact]
    public void Lasting_jump_is_accepted_after_being_held_three_times()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("board", glitchy: true)]);
        filter.Apply([40f]);

        var seen = Enumerable.Range(0, 5).Select(_ => filter.Apply([80f])[0]).ToArray();

        Assert.Equal([40f, 40f, 40f, 80f, 80f], seen);
    }

    [Fact]
    public void Non_glitchy_sensors_follow_fast_changes()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("cpu")]);
        filter.Apply([35f]);

        Assert.Equal(90f, filter.Apply([90f])[0]);   // a CPU really does jump under load
    }

    [Fact]
    public void Missing_readings_do_not_reset_the_reference_value()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("board", glitchy: true)]);
        filter.Apply([30f]);
        Assert.True(float.IsNaN(filter.Apply([float.NaN])[0]));

        Assert.Equal(30f, filter.Apply([110f])[0]);
    }

    /// <summary>Feeds the readings one by one; returns the index of the one that got the sensor dropped, or -1.</summary>
    private static int DroppedAt(ReadingFilter filter, IEnumerable<float> readings)
    {
        var n = 0;
        foreach (var v in readings)
        {
            filter.Apply([v]);
            if (filter.NewlyUnstable.Count > 0) return n;
            n++;
        }
        return -1;
    }

    private static ReadingFilter BoardFilter(string? name = null)
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("board", glitchy: true, name: name)]);
        return filter;
    }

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

    [Fact]
    public void Floating_input_recorded_on_a_real_board_is_dropped_for_good()
    {
        var filter = BoardFilter();

        var at = DroppedAt(filter, FloatingInput);

        Assert.InRange(at, 1, ReadingFilter.UnstableWindow);
        Assert.True(float.IsNaN(filter.Apply([36f])[0]));
        Assert.Empty(filter.NewlyUnstable);   // told once
    }

    [Fact]
    public void Dropped_sensor_stays_dropped_when_the_sensor_list_changes()
    {
        var filter = BoardFilter();
        DroppedAt(filter, FloatingInput);

        filter.Reset([Sensor("new"), Sensor("board", glitchy: true)]);

        Assert.Equal([40f, float.NaN], filter.Apply([40f, 36f]));
    }

    [Fact]
    public void Two_one_off_spikes_do_not_drop_a_sensor()
    {
        var filter = BoardFilter();

        Assert.Equal(-1, DroppedAt(filter, [36f, 110f, 36f, 36f, 110f, 36f, 36f]));
        Assert.Equal(36f, filter.Apply([36f])[0]);
    }

    [Fact]
    public void Jumps_spread_over_a_long_time_do_not_drop_a_sensor()
    {
        var filter = BoardFilter();
        var calm = Enumerable.Repeat(36f, ReadingFilter.UnstableWindow);

        Assert.Equal(-1, DroppedAt(filter, Enumerable.Repeat(calm.Append(110f), 10).SelectMany(r => r)));
    }

    [Fact]
    public void Steady_heating_and_cooling_does_not_drop_a_sensor()
    {
        var ramp = Enumerable.Range(0, 1000).Select(n => 60f + 40f * MathF.Sin(n / 4f));   // up to 10 °C per reading

        Assert.Equal(-1, DroppedAt(BoardFilter(), ramp));
    }

    [Theory]
    [InlineData("CPU Package", true)]
    [InlineData("CPU (PECI)", true)]
    [InlineData("PECI 0 Calibrated", true)]
    [InlineData("Temperature #5", false)]
    [InlineData("VRM MOS", false)]
    public void Board_copy_of_the_cpu_temperature_may_jump(string name, bool kept)
    {
        var bursts = Enumerable.Range(0, 100).Select(n => n % 10 < 5 ? 40f : 85f);

        Assert.Equal(kept, DroppedAt(BoardFilter(name), bursts) < 0);
    }

    [Fact]
    public void Non_glitchy_sensor_is_never_dropped()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("cpu")]);

        Assert.Equal(-1, DroppedAt(filter, FloatingInput));
    }

    [Fact]
    public void Apply_rejects_a_row_that_does_not_match_the_sensor_list()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("a")]);

        Assert.Throws<ArgumentException>(() => filter.Apply([1f, 2f]));
    }

    [Fact]
    public void Apply_does_not_modify_the_raw_row()
    {
        var filter = new ReadingFilter();
        filter.Reset([Sensor("a")]);
        var raw = new[] { 5f };

        filter.Apply(raw);

        Assert.Equal(5f, raw[0]);
    }
}
