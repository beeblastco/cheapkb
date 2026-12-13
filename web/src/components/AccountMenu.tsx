import type { SettingsTab } from "@/components/SettingsDialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Identity, UsageSummary } from "@/lib/types";
import { formatPercent } from "@/lib/utils";
import {
  HelpCircle,
  LogOut,
  Plug,
  Scale,
  Settings,
  Shield,
} from "lucide-react";
import { useState } from "react";

const POLICIES = {
  terms: {
    title: "Terms and conditions",
    description:
      "Only upload material you are allowed to process. This service is provided as-is for private knowledge retrieval.",
  },
  privacy: {
    title: "Privacy policy",
    description:
      "Source files, metadata, and vectors are stored in this project's private AWS resources and isolated by your signed identity.",
  },
} as const;

/** Avatar menu in the documents toolbar. Shows plan usage and opens Settings on a tab,
 * the policy dialogs, help, and sign-out here or on every device. */
export function AccountMenu({
  identity,
  onOpenSettings,
  onSignOut,
  onSignOutEverywhere,
  usage,
}: {
  identity: Identity;
  onOpenSettings: (tab: SettingsTab) => void;
  onSignOut: () => void;
  onSignOutEverywhere: () => void;
  usage: UsageSummary | null;
}): React.JSX.Element {
  const [policy, setPolicy] = useState<keyof typeof POLICIES | null>(null);
  const { profile } = identity;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="Account menu"
          className="cursor-pointer"
          render={<Button size="icon-sm" variant="ghost" />}
        >
          <Avatar>
            {profile.picture ? (
              <AvatarImage alt={profile.name} src={profile.picture} />
            ) : null}
            <AvatarFallback>{profile.initials}</AvatarFallback>
          </Avatar>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>
              <div className="flex flex-col gap-1">
                <span className="truncate text-foreground">{profile.name}</span>
                <span className="truncate font-normal text-muted-foreground">
                  {profile.email || "Google account"}
                </span>
                {usage ? (
                  <span className="truncate font-normal text-muted-foreground">
                    {formatPercent(usage.pctUsed)} of {usage.planLabel} plan
                    used
                  </span>
                ) : null}
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="cursor-pointer"
              onClick={() => onOpenSettings("usage")}
            >
              <Settings /> Settings
            </DropdownMenuItem>
            <DropdownMenuItem
              className="cursor-pointer"
              onClick={() => onOpenSettings("agent")}
            >
              <Plug /> Connect agent
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              className="cursor-pointer"
              onClick={() => setPolicy("terms")}
            >
              <Scale /> Terms and conditions
            </DropdownMenuItem>
            <DropdownMenuItem
              className="cursor-pointer"
              onClick={() => setPolicy("privacy")}
            >
              <Shield /> Privacy policy
            </DropdownMenuItem>
            <DropdownMenuItem
              className="cursor-pointer"
              render={
                <a
                  href="https://github.com/beeblastco/cheapkb/issues"
                  rel="noreferrer"
                  target="_blank"
                />
              }
            >
              <HelpCircle /> Help
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              className="cursor-pointer"
              onClick={onSignOut}
              variant="destructive"
            >
              <LogOut /> Log out
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={onSignOutEverywhere}
              variant="destructive"
            >
              <LogOut /> Log out everywhere (MCP keys stay active)
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog
        onOpenChange={(open) => !open && setPolicy(null)}
        open={Boolean(policy)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{policy ? POLICIES[policy].title : ""}</DialogTitle>
            <DialogDescription>
              {policy ? POLICIES[policy].description : ""}
            </DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    </>
  );
}
