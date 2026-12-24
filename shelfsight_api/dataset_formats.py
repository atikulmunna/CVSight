"""Write a prepared, split dataset in the layouts that common training tools read.

COCO, CSV, CreateML, and TFRecord use the Roboflow-style layout of one folder per split;
YOLO and YOLO segmentation use the Ultralytics images and labels folders with data.yaml.
Product outlines reach COCO as segmentations and YOLO segmentation as polygons; the other
formats hold boxes only.
"""

from __future__ import annotations

import csv
import io
import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any

import yaml

from shelfsight_api.export_archive import StoredEntries
from shelfsight_api.export_split import SPLITS
from shelfsight_api.tfrecord import (
    bytes_feature,
    example_bytes,
    float_feature,
    int64_feature,
    tfrecord_parts,
)

DATASET_FORMATS = ("coco", "yolo", "yolo-seg", "csv", "createml", "tfrecord")
YOLO_FOLDERS = {"train": "train", "valid": "val", "test": "test"}


@dataclass(frozen=True)
class ExportBox:
    class_index: int
    # Pixels, from the image's top-left corner.
    x: float
    y: float
    width: float
    height: float
    # A product's outline in instance segmentation projects, in the same pixels; the box
    # is its bounds.
    polygon: tuple[tuple[float, float], ...] | None = None


@dataclass(frozen=True)
class ExportImage:
    file_name: str
    split: str
    width: int
    height: int
    image_format: str
    # Called when the photo is written, so photos are not all in memory at once.
    read_data: Callable[[], bytes]
    boxes: tuple[ExportBox, ...]


Writer = Callable[[StoredEntries, Sequence[str], Sequence[ExportImage]], None]


def write_dataset(
    entries: StoredEntries,
    dataset_format: str,
    classes: Sequence[str],
    images: Sequence[ExportImage],
) -> None:
    writers: dict[str, Writer] = {
        "coco": _coco,
        "yolo": _yolo,
        "yolo-seg": _yolo_seg,
        "csv": _csv,
        "createml": _createml,
        "tfrecord": _tfrecord,
    }
    writers[dataset_format](entries, classes, images)


def _coco(
    entries: StoredEntries, classes: Sequence[str], images: Sequence[ExportImage]
) -> None:
    _add_split_images(entries, images)
    for split, split_images in _by_split(images):
        coco_images: list[dict[str, Any]] = []
        annotations: list[dict[str, Any]] = []
        for number, image in enumerate(split_images, start=1):
            coco_images.append(
                {"id": number, "file_name": image.file_name,
                 "width": image.width, "height": image.height}
            )
            for box in image.boxes:
                annotations.append(
                    {
                        "id": len(annotations) + 1,
                        "image_id": number,
                        "category_id": box.class_index + 1,
                        "bbox": [
                            _round(box.x), _round(box.y), _round(box.width), _round(box.height)
                        ],
                        # A box without an outline has no mask: COCO's empty segmentation.
                        "segmentation": (
                            [[_round(value) for point in box.polygon for value in point]]
                            if box.polygon
                            else []
                        ),
                        "area": _round(
                            _polygon_area(box.polygon) if box.polygon else box.width * box.height
                        ),
                        "iscrowd": 0,
                    }
                )
        document = _json(
            {
                "categories": [
                    {"id": index + 1, "name": name, "supercategory": "shelf"}
                    for index, name in enumerate(classes)
                ],
                "images": coco_images,
                "annotations": annotations,
            }
        )
        entries.add(f"{split}/_annotations.coco.json", [document])


def _yolo(
    entries: StoredEntries, classes: Sequence[str], images: Sequence[ExportImage]
) -> None:
    _ultralytics(entries, classes, images, _yolo_box_line)


def _yolo_seg(
    entries: StoredEntries, classes: Sequence[str], images: Sequence[ExportImage]
) -> None:
    _ultralytics(entries, classes, images, _yolo_polygon_line)


def _yolo_box_line(box: ExportBox, image: ExportImage) -> str:
    return (
        f"{box.class_index} {(box.x + box.width / 2) / image.width:.6f} "
        f"{(box.y + box.height / 2) / image.height:.6f} "
        f"{box.width / image.width:.6f} {box.height / image.height:.6f}\n"
    )


# A segmentation label file cannot mix boxes and polygons, so a box without an outline is
# written as its four corners.
def _yolo_polygon_line(box: ExportBox, image: ExportImage) -> str:
    right, bottom = box.x + box.width, box.y + box.height
    polygon = box.polygon or ((box.x, box.y), (right, box.y), (right, bottom), (box.x, bottom))
    points = " ".join(f"{x / image.width:.6f} {y / image.height:.6f}" for x, y in polygon)
    return f"{box.class_index} {points}\n"


def _ultralytics(
    entries: StoredEntries,
    classes: Sequence[str],
    images: Sequence[ExportImage],
    label_line: Callable[[ExportBox, ExportImage], str],
) -> None:
    present: set[str] = set()
    for image in images:
        folder = YOLO_FOLDERS[image.split]
        present.add(folder)
        entries.add(f"images/{folder}/{image.file_name}", [image.read_data()])
        entries.add(
            f"labels/{folder}/{PurePosixPath(image.file_name).stem}.txt",
            (label_line(box, image).encode("utf-8") for box in image.boxes),
        )
    data: dict[str, object] = {
        "path": ".",
        **{folder: f"images/{folder}" for folder in ("train", "val", "test") if folder in present},
        "nc": len(classes),
        "names": list(classes),
    }
    entries.add(
        "data.yaml", [yaml.safe_dump(data, sort_keys=False, allow_unicode=True).encode()]
    )


def _csv(
    entries: StoredEntries, classes: Sequence[str], images: Sequence[ExportImage]
) -> None:
    _add_split_images(entries, images)
    for split, split_images in _by_split(images):
        output = io.StringIO()
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(["filename", "width", "height", "class", "xmin", "ymin", "xmax", "ymax"])
        for image in split_images:
            for box in image.boxes:
                writer.writerow(
                    [image.file_name, image.width, image.height, classes[box.class_index],
                     round(box.x), round(box.y),
                     round(box.x + box.width), round(box.y + box.height)]
                )
        entries.add(f"{split}/_annotations.csv", [output.getvalue().encode("utf-8")])


def _createml(
    entries: StoredEntries, classes: Sequence[str], images: Sequence[ExportImage]
) -> None:
    _add_split_images(entries, images)
    for split, split_images in _by_split(images):
        document = _json(
            [
                {
                    "image": image.file_name,
                    # CreateML places each box by its center, in pixels.
                    "annotations": [
                        {
                            "label": classes[box.class_index],
                            "coordinates": {
                                "x": _round(box.x + box.width / 2),
                                "y": _round(box.y + box.height / 2),
                                "width": _round(box.width),
                                "height": _round(box.height),
                            },
                        }
                        for box in image.boxes
                    ],
                }
                for image in split_images
            ]
        )
        entries.add(f"{split}/_annotations.createml.json", [document])


def _tfrecord(
    entries: StoredEntries, classes: Sequence[str], images: Sequence[ExportImage]
) -> None:
    entries.add("label_map.pbtxt", [_label_map(classes)])
    for split, split_images in _by_split(images):
        entries.add(
            f"{split}/{split}.tfrecord",
            tfrecord_parts(_tf_example(image, classes) for image in split_images),
        )


def _tf_example(image: ExportImage, classes: Sequence[str]) -> bytes:
    """The feature names the TensorFlow Object Detection API reads."""
    boxes = image.boxes
    return example_bytes(
        {
            "image/height": int64_feature([image.height]),
            "image/width": int64_feature([image.width]),
            "image/filename": bytes_feature([image.file_name.encode("utf-8")]),
            "image/source_id": bytes_feature([image.file_name.encode("utf-8")]),
            "image/encoded": bytes_feature([image.read_data()]),
            "image/format": bytes_feature([image.image_format.encode("utf-8")]),
            "image/object/bbox/xmin": float_feature([b.x / image.width for b in boxes]),
            "image/object/bbox/xmax": float_feature([(b.x + b.width) / image.width for b in boxes]),
            "image/object/bbox/ymin": float_feature([b.y / image.height for b in boxes]),
            "image/object/bbox/ymax": float_feature(
                [(b.y + b.height) / image.height for b in boxes]
            ),
            "image/object/class/text": bytes_feature(
                [classes[b.class_index].encode("utf-8") for b in boxes]
            ),
            "image/object/class/label": int64_feature([b.class_index + 1 for b in boxes]),
        }
    )


def _label_map(classes: Sequence[str]) -> bytes:
    items = []
    for index, name in enumerate(classes, start=1):
        escaped = name.replace("\\", "\\\\").replace('"', '\\"')
        items.append(f'item {{\n  id: {index}\n  name: "{escaped}"\n}}\n')
    return "".join(items).encode("utf-8")


def _add_split_images(entries: StoredEntries, images: Sequence[ExportImage]) -> None:
    for image in images:
        entries.add(f"{image.split}/{image.file_name}", [image.read_data()])


def _by_split(images: Sequence[ExportImage]) -> list[tuple[str, list[ExportImage]]]:
    grouped = [(split, [image for image in images if image.split == split]) for split in SPLITS]
    return [(split, split_images) for split, split_images in grouped if split_images]


# The shoelace formula: the area enclosed by an outline.
def _polygon_area(polygon: Sequence[tuple[float, float]]) -> float:
    twice = sum(
        x * next_y - next_x * y
        for (x, y), (next_x, next_y) in zip(polygon, [*polygon[1:], polygon[0]], strict=True)
    )
    return abs(twice) / 2


def _round(value: float) -> float:
    return round(value, 3)


def _json(value: Any) -> bytes:
    return json.dumps(value, indent=2, ensure_ascii=False).encode("utf-8")
