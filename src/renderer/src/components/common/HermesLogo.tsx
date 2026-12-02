import icon from "../../assets/robot_icon_512.png";

function HermesLogo({ size = 32 }: { size?: number }): React.JSX.Element {
  return (
    <img
      src={icon}
      width={size}
      height={size}
      className="rounded-xl"
      alt="Персональный ИИ Ассистент"
    />
  );
}

export default HermesLogo;
