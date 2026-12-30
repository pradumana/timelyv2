using System.Text.Json;
using System.Text.Json.Serialization;

namespace Timely.Api.Infra;

/// <summary>
/// EF providers (SQLite) hand back DateTime with Kind=Unspecified; serialize every
/// API timestamp as an explicit UTC ISO-8601 round-trip string so clients never
/// guess a timezone. Server time remains the canonical record.
/// </summary>
public sealed class UtcDateTimeConverter : JsonConverter<DateTime>
{
    public override DateTime Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        => reader.TokenType == JsonTokenType.String
            ? DateTime.Parse(reader.GetString()!, System.Globalization.CultureInfo.InvariantCulture,
                  System.Globalization.DateTimeStyles.RoundtripKind)
            : default;

    public override void Write(Utf8JsonWriter writer, DateTime value, JsonSerializerOptions options)
    {
        var utc = value.Kind == DateTimeKind.Unspecified
            ? DateTime.SpecifyKind(value, DateTimeKind.Utc)
            : value.ToUniversalTime();
        writer.WriteStringValue(utc.ToString("O"));
    }
}

public sealed class UtcNullableDateTimeConverter : JsonConverter<DateTime?>
{
    public override DateTime? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        => reader.TokenType == JsonTokenType.String
            ? DateTime.Parse(reader.GetString()!, System.Globalization.CultureInfo.InvariantCulture,
                  System.Globalization.DateTimeStyles.RoundtripKind)
            : null;

    public override void Write(Utf8JsonWriter writer, DateTime? value, JsonSerializerOptions options)
    {
        if (value is { } v)
        {
            var utc = v.Kind == DateTimeKind.Unspecified
                ? DateTime.SpecifyKind(v, DateTimeKind.Utc)
                : v.ToUniversalTime();
            writer.WriteStringValue(utc.ToString("O"));
        }
        else
        {
            writer.WriteNullValue();
        }
    }
}
