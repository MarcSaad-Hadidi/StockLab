using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace StockLab.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class AddUserSessionRevocations : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "UserSessionRevocations",
                columns: table => new
                {
                    UserId = table.Column<Guid>(type: "uniqueidentifier", nullable: false),
                    SessionId = table.Column<Guid>(type: "uniqueidentifier", nullable: false),
                    RetainUntilUtc = table.Column<DateTime>(type: "datetime2", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_UserSessionRevocations", x => new { x.UserId, x.SessionId });
                    table.ForeignKey(
                        name: "FK_UserSessionRevocations_Users_UserId",
                        column: x => x.UserId,
                        principalTable: "Users",
                        principalColumn: "Id");
                });

            migrationBuilder.CreateIndex(
                name: "IX_UserSessionRevocations_RetainUntilUtc",
                table: "UserSessionRevocations",
                column: "RetainUntilUtc");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""
                IF EXISTS (
                    SELECT 1 FROM [UserSessionRevocations] WITH (TABLOCKX, HOLDLOCK)
                    WHERE [RetainUntilUtc] >= SYSUTCDATETIME()
                )
                BEGIN
                    THROW 51044, 'Active session revocations must expire before this migration can be rolled back.', 1;
                END;
                """);

            migrationBuilder.DropTable(
                name: "UserSessionRevocations");
        }
    }
}
