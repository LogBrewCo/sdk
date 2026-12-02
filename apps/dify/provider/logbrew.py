from typing import Any

from dify_plugin import ToolProvider
from dify_plugin.errors.tool import ToolProviderCredentialValidationError
from logbrew_dify import read
from logbrew_mcp import LogBrewError


class LogBrewProvider(ToolProvider):
    def _validate_credentials(self, credentials: dict[str, Any]) -> None:
        try:
            read(credentials, "issues_list", {"limit": 1})
        except LogBrewError as error:
            raise ToolProviderCredentialValidationError(str(error)) from None
