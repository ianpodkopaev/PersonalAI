import icon from "../../assets/robot_icon_512.png";

function HermesLogo({ size = 32 }: { size?: number }): React.JSX.Element {
  return (
    <img
      src={icon}
      width={size}
      height={size}
      className="rounded-xl"
      alt="ÐÐµÑÑÐ¾Ð½Ð°Ð»ÑÐ½ÑÐ¹ ÐÐ ÐÑÑÐ¸ÑÑÐµÐ½Ñ"
    />
  );
}

export default HermesLogo;
