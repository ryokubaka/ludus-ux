"use client"

import { Loader2, UserCog } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { GoadReassignDialogProps } from "./types"

export function GoadReassignDialog({
  open,
  instance,
  reassignUsers,
  reassignTargetUser,
  reassignTargetRange,
  reassigning,
  onClose,
  onTargetUserChange,
  onTargetRangeChange,
  onSubmit,
}: GoadReassignDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !reassigning) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <UserCog className="h-4 w-4 text-primary" />
            Reassign instance
          </DialogTitle>
          <DialogDescription>
            This gives the GOAD workspace files on the server, and the linked Ludus range, to the user you choose.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="goad-reassign-user">User</Label>
          <select
            id="goad-reassign-user"
            className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            value={reassignTargetUser}
            onChange={(e) => onTargetUserChange(e.target.value)}
          >
            <option value="">Select a user</option>
            {reassignUsers.map((u) => (
              <option key={u.userID} value={u.userID}>
                {u.userID}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="goad-reassign-range">Range id (optional)</Label>
          <Input
            id="goad-reassign-range"
            className="font-mono"
            placeholder={instance.ludusRangeId ?? "e.g. user1-GOAD-Mini-ABC123"}
            value={reassignTargetRange}
            onChange={(e) => onTargetRangeChange(e.target.value)}
            aria-describedby="goad-reassign-range-help"
          />
          <p id="goad-reassign-range-help" className="text-xs text-muted-foreground">
            Leave blank to keep the current range: <code>{instance.ludusRangeId ?? "none"}</code>.
          </p>
        </div>
        <DialogFooter className="gap-2 sm:space-x-0">
          <Button variant="ghost" onClick={onClose} disabled={reassigning}>
            Cancel
          </Button>
          <Button onClick={onSubmit} disabled={!reassignTargetUser || reassigning}>
            {reassigning ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserCog className="h-4 w-4" />}
            Reassign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
