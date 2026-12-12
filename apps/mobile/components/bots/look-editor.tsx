import { uuid } from "expo";
import { Pressable, View } from "react-native";
import { accessoryNames, colorChoices, faceNames, lookFromSeed, shapeNames, withPart, type Look } from "../../lib/avatar/look";
import { avatarSpec } from "../../lib/avatar/parts";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { SelectField } from "../shared/form";

export const randomLook = () => lookFromSeed(uuid.v4().slice(0, 6));

const choices = <Value extends string>(names: Readonly<Record<Value, string>>) =>
  (Object.keys(names) as Value[]).map((value) => ({ value, label: names[value] }));

export function LookEditor({ look, name, disabled, onChange }: { look: Look; name: string; disabled: boolean; onChange: (look: Look) => void }) {
  const spec = avatarSpec(look.avatar);
  const part = (change: Parameters<typeof withPart>[1]) => onChange({ ...look, avatar: withPart(look.avatar, change) });
  return <View className="gap-4">
    <View className="flex-row items-center gap-4">
      <BotAvatar bot={{ name: name || "New bot", ...look }} size={84} />
      <View className="flex-1"><Button label="New look" secondary disabled={disabled} onPress={() => onChange(randomLook())} /></View>
    </View>
    <View accessibilityRole="radiogroup" accessibilityLabel="Color" className="flex-row flex-wrap">
      {colorChoices(look.color).map(({ name: label, hex }) => {
        const checked = hex === look.color.toLowerCase();
        return <Pressable key={hex} accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked, disabled }} disabled={disabled}
          onPress={() => onChange({ ...look, color: hex })} className="size-12 items-center justify-center">
          <View className={`size-10 items-center justify-center rounded-full border-2 ${checked ? "border-foreground" : "border-transparent"}`}>
            <View className="size-7 rounded-full" style={{ backgroundColor: hex }} />
          </View>
        </Pressable>;
      })}
    </View>
    <SelectField label="Shape" value={spec.shape} options={choices(shapeNames)} disabled={disabled} onChange={(shape) => part({ shape })} />
    <SelectField label="Eyes" value={spec.face} options={choices(faceNames)} disabled={disabled} onChange={(face) => part({ face })} />
    <SelectField label="Accessory" value={spec.accessory} options={choices(accessoryNames)} disabled={disabled} onChange={(accessory) => part({ accessory })} />
  </View>;
}
