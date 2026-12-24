// Stand-in for a page that isn't in the React panel yet: links to the same page in the current panel.
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const NotMoved = ({ page }) => (
  <>
    <h2 className="text-2xl font-semibold">{page.label}</h2>
    <p className="mt-1 mb-6 text-muted-foreground">{page.lead}</p>
    <Card className="max-w-xl">
      <CardHeader><CardTitle>This page hasn't moved yet</CardTitle><CardDescription>It still runs in the current admin panel. You are already signed in there.</CardDescription></CardHeader>
      <CardContent><Button asChild><a href={`/admin#/${page.id}`}>Open {page.label}</a></Button></CardContent>
    </Card>
  </>
);
