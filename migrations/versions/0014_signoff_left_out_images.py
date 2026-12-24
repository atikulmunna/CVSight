"""Record how many unfinished photos a reviewer left out of a signed release.

Sign-off now stops at unfinished photos unless the reviewer leaves them out. Exports
skip those photos only when this count is above zero, so releases signed before this
migration keep exporting every photo.

Revision ID: 0014_signoff_left_out_images
Revises: 0013_project_types_and_polygons
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0014_signoff_left_out_images"
down_revision: str | None = "0013_project_types_and_polygons"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # The server default fills existing rows without firing the immutability trigger.
    op.add_column(
        "dataset_review_signoffs",
        sa.Column(
            "left_out_image_count",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )
    op.create_check_constraint(
        "ck_dataset_review_signoffs_left_out",
        "dataset_review_signoffs",
        "left_out_image_count >= 0",
    )


def downgrade() -> None:
    releases = op.get_bind().execute(
        sa.text("SELECT count(*) FROM dataset_review_signoffs WHERE left_out_image_count > 0")
    ).scalar_one()
    if releases:
        raise RuntimeError(
            "signed releases left photos out; without this column their exports would "
            "include those photos, so this downgrade will not remove it"
        )
    op.drop_constraint(
        "ck_dataset_review_signoffs_left_out", "dataset_review_signoffs", type_="check"
    )
    op.drop_column("dataset_review_signoffs", "left_out_image_count")
