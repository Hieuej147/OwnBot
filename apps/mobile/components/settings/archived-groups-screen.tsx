import { useIsFocused, useRouter } from "expo-router";
import { Text } from "../shared/text";
import { useGroups } from "../../lib/groups/queries";
import { Row, RowGroup } from "../shared/form";
import { ListScreen } from "../shared/list-screen";

export function ArchivedGroupsScreen() {
  const router = useRouter();
  return <ListScreen title="Archived groups" query={useGroups(useIsFocused(), true)} failure="Could not load the archived groups.">{(groups) => groups.length
    ? <RowGroup>{groups.map((group) => <Row key={group.id} icon="users" label={group.name} onPress={() => router.push({ pathname: "/group/[groupId]", params: { groupId: group.id } })} />)}</RowGroup>
    : <Text className="text-muted-foreground">No archived groups.</Text>}</ListScreen>;
}
