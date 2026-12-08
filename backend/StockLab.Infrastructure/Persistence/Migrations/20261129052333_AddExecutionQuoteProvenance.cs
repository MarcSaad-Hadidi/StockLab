using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace StockLab.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddExecutionQuoteProvenance : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "QuoteObservedAtUtc",
                table: "Transactions",
                type: "datetimeoffset(7)",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "QuoteSource",
                table: "Transactions",
                type: "varchar(16)",
                nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "QuoteObservedAtUtc",
                table: "PriceAlerts",
                type: "datetimeoffset(7)",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "QuoteSource",
                table: "PriceAlerts",
                type: "varchar(16)",
                maxLength: 16,
                nullable: true);

            migrationBuilder.AddCheckConstraint(
                name: "CK_Transactions_QuoteProvenance",
                table: "Transactions",
                sql: "([QuoteSource] IS NULL AND [QuoteObservedAtUtc] IS NULL) OR ([QuoteSource] IS NOT NULL AND [QuoteObservedAtUtc] IS NOT NULL AND [QuoteSource] IN ('TwelveData', 'Mock'))");

            migrationBuilder.AddCheckConstraint(
                name: "CK_PriceAlerts_QuoteProvenance",
                table: "PriceAlerts",
                sql: "([QuoteSource] IS NULL AND [QuoteObservedAtUtc] IS NULL) OR ([Status] = 'Triggered' AND [QuoteSource] IS NOT NULL AND [QuoteObservedAtUtc] IS NOT NULL AND [QuoteSource] IN ('TwelveData', 'Mock'))");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "CK_Transactions_QuoteProvenance",
                table: "Transactions");

            migrationBuilder.DropCheckConstraint(
                name: "CK_PriceAlerts_QuoteProvenance",
                table: "PriceAlerts");

            migrationBuilder.DropColumn(
                name: "QuoteObservedAtUtc",
                table: "Transactions");

            migrationBuilder.DropColumn(
                name: "QuoteSource",
                table: "Transactions");

            migrationBuilder.DropColumn(
                name: "QuoteObservedAtUtc",
                table: "PriceAlerts");

            migrationBuilder.DropColumn(
                name: "QuoteSource",
                table: "PriceAlerts");
        }
    }
}
