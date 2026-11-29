using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace StockLab.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddPortfolioCurrencyPreference : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "PortfolioCurrency",
                table: "Users",
                type: "char(3)",
                nullable: false,
                defaultValue: "USD",
                collation: "Latin1_General_100_BIN2");

            migrationBuilder.AddCheckConstraint(
                name: "CK_Users_PortfolioCurrency",
                table: "Users",
                sql: "[PortfolioCurrency] IN ('USD', 'CAD')");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "CK_Users_PortfolioCurrency",
                table: "Users");

            migrationBuilder.DropColumn(
                name: "PortfolioCurrency",
                table: "Users");
        }
    }
}
