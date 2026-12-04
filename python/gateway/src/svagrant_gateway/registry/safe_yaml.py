"""Safe YAML construction with duplicate mapping keys rejected at every level."""

from typing import Any

import yaml


class UniqueSafeLoader(yaml.SafeLoader):
    def construct_mapping(self, node: yaml.MappingNode, deep: bool = False) -> Any:
        self.flatten_mapping(node)
        keys = set()
        for key_node, _ in node.value:
            key = self.construct_object(key_node, deep=deep)
            try:
                if key in keys:
                    raise yaml.constructor.ConstructorError("Duplicate YAML key")
                keys.add(key)
            except TypeError:
                raise yaml.constructor.ConstructorError("Invalid YAML key") from None
        return super().construct_mapping(node, deep=deep)


def load_yaml(text: str) -> object:
    return yaml.load(text, Loader=UniqueSafeLoader)
