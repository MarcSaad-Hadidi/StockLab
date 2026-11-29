using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace StockLab.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddPriceAlertMonitoringState : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "PriceAlertMonitoringStates",
                columns: table => new
                {
                    PriceAlertId = table.Column<Guid>(type: "uniqueidentifier", nullable: false),
                    AlertVersion = table.Column<byte[]>(type: "varbinary(8)", nullable: true),
                    AlertUpdatedAtUtc = table.Column<DateTime>(type: "datetime2", nullable: true),
                    Status = table.Column<string>(type: "varchar(16)", nullable: false),
                    Reason = table.Column<string>(type: "varchar(24)", nullable: true),
                    CycleStartedAtUtc = table.Column<DateTime>(type: "datetime2", nullable: true),
                    LastSuccessfulCheckAtUtc = table.Column<DateTime>(type: "datetime2", nullable: true),
                    NextCheckAtUtc = table.Column<DateTime>(type: "datetime2", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_PriceAlertMonitoringStates", x => x.PriceAlertId);
                    table.ForeignKey(
                        name: "FK_PriceAlertMonitoringStates_PriceAlerts_PriceAlertId",
                        column: x => x.PriceAlertId,
                        principalTable: "PriceAlerts",
                        principalColumn: "Id");
                });

            migrationBuilder.Sql("""
                INSERT INTO [PriceAlertMonitoringStates] ([PriceAlertId], [Status])
                SELECT [Id], 'Pending' FROM [PriceAlerts];
                """);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "PriceAlertMonitoringStates");
        }
    }
}
