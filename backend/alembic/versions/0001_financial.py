"""FinGenie schema after the eight historical migrations."""

from pathlib import Path

from alembic import op

revision = "0001_financial"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    sql = Path(__file__).with_suffix(".sql").read_text()
    with op.get_bind().connection.driver_connection.cursor() as cursor:
        cursor.execute(sql, prepare=False)


def downgrade():
    raise RuntimeError("Restore the pre-migration branch to recover financial data.")
