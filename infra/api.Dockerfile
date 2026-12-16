FROM mcr.microsoft.com/dotnet/sdk:9.0 AS build
WORKDIR /src
COPY backend/src/Timely.Api/Timely.Api.csproj backend/src/Timely.Api/
RUN dotnet restore backend/src/Timely.Api/Timely.Api.csproj
COPY backend/src backend/src
RUN dotnet publish backend/src/Timely.Api/Timely.Api.csproj -c Release -o /app --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:9.0 AS final
WORKDIR /app
COPY --from=build /app .
EXPOSE 5000
# Hosts like Railway inject PORT at runtime; fall back to 5000 locally.
ENTRYPOINT ["sh", "-c", "ASPNETCORE_URLS=http://+:${PORT:-5000} dotnet Timely.Api.dll"]
