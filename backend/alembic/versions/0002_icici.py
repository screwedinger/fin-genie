"""Extend statement source kinds to BIFF8."""

from pathlib import Path

from alembic import op

revision = "0002_icici"
down_revision = "0001_financial"
branch_labels = None
depends_on = None


def upgrade():
    sql = Path(__file__).with_suffix(".sql").read_text()
    with op.get_bind().connection.driver_connection.cursor() as cursor:
        cursor.execute(sql, prepare=False)


def downgrade():
    raise RuntimeError("Restore the pre-migration branch to recover financial data.")
